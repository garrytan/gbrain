/**
 * The seal's change token on a Postgres primary (src/shadow/seal.ts): a seal written at close is confirmed at the next
 * start only when the database shows nothing was written in between, judged from the database's own write counters
 * of the copied relations, not from the evidence rows another writer might never record.
 *
 * Protects: a writer whose evidence row is refreshed but is not the newest row, a role that has no way to record
 * evidence, a write while both evidence tables are locked, a write that was still open (or prepared) when the seal was
 * confirmed, a statistics reset, a TRUNCATE or a dropped-and-recreated relation, a server with track_counts off, and a
 * write that began only after the confirmation, are each refused with a named reason (or revoked after the child took
 * the confirmation). Each test fails on the writer-fingerprint seal for its own reason: it asserts the verdict.
 * Regression it catches: a restart trusted because the recorded evidence did not move while an unrecorded write did.
 * Needs DATABASE_URL; skips without it. The PREPARE TRANSACTION case needs a server with max_prepared_transactions > 0
 * and runs only when GBRAIN_TEST_PREPARED_DATABASE_URL names one (it is listed as skipped otherwise).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { randomUUID } from 'node:crypto';
import { createHash } from 'node:crypto';
import { createServer, connect as netConnect, type AddressInfo, type Socket } from 'node:net';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { startConsumerHeartbeat } from '../../src/core/persistence/consumer-heartbeat.ts';
import { hasDatabase } from './helpers.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { openReadSource, type ReadSource } from '../../src/shadow/read-pool.ts';
import { installWriterHooks } from '../../src/shadow/writer-hooks.ts';
import { installCaptureHooks } from '../../src/shadow/capture-hooks.ts';
import { captureReader, closeCaptureReaders } from '../../src/shadow/pg-capture.ts';
import { confirmSeal, quietSince, sealMark } from '../../src/shadow/seal.ts';
import * as sealModule from '../../src/shadow/seal.ts';
import { readSeedRecord, SEED_RECORD_VERSION, writeSeedRecord, type SeedRecord } from '../../src/shadow/seed.ts';
import { heldConfig, type HeldConfig } from '../../src/shadow/config-held.ts';
import { intervalDigest, rowDigest, sortKey } from '../../src/shadow/follow-digest.ts';

const d = hasDatabase() ? describe : describe.skip;
const preparedUrl = process.env.GBRAIN_TEST_PREPARED_DATABASE_URL ?? '';

type Template = Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let template: Template;
let engine: PostgresEngine;
let close: () => Promise<void>;
let dir: string;
let reads: ReadSource;
const dirs: string[] = [];
const sockets: Array<ReturnType<typeof postgres>> = [];
const sources: ReadSource[] = [];

const url = (): string => (engine as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl;
const deps = (r: ReadSource = reads) => ({ dir, reads: r, postgres: true as const, primary: engine, rpc: copyRpc as never });

/**
 * The follow child's two answers about the copy's `config` (seal.ts `config_differs`): the row count and interval digest
 * of the rows it was told (`relationDigest`, the shared byte contract, follow-digest.ts), and the settings the store holds
 * (config-held.ts `configHeld`). Both are computed here from a plain SELECT, not through the seal's own paging. `copy`
 * null: the copy mirrors Postgres (every session whose config the follower has applied); a value: the copy as it was when
 * `copyNow()` took it, so a later write is one the copy has not seen. `copyFails`: the child does not answer.
 */
interface CopyConfig { rows: number; told: { rows: number; digest: string }; held: HeldConfig }
let copy: CopyConfig | null = null;
let copyFails = false;
const configRows = async (): Promise<Array<{ key: string; value: string | null }>> =>
  engine.executeRaw<{ key: string; value: string | null }>('SELECT key::text AS key, value::text AS value FROM config ORDER BY key COLLATE "C"');
async function configDigestNow(): Promise<CopyConfig> {
  const all = await configRows();
  const key = [{ name: 'key', type: 'text', category: 'S', collatable: true, generated: false }];
  const rows = all.map((r) => ({ sort: sortKey(key, [r.key]), digest: rowDigest({ key: r.key, value: r.value }) }));
  return { rows: rows.length, told: { rows: rows.length, digest: intervalDigest(rows).toString('hex') }, held: heldConfig(all.map((r) => [r.key, r.value ?? ''] as const)) };
}
const copyNow = async (): Promise<void> => { copy = await configDigestNow(); };
/** Whether an rpc is one of the seal's two config questions. */
const configQuestion = (method: string, args: Record<string, unknown>): boolean => method === 'configHeld' || (method === 'relationDigest' && args.relation === 'config');
async function copyRpc(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
  if (copyFails) throw new Error('the child did not answer');
  if (method === 'relationDigest' && args.relation === 'config') return (copy ?? await configDigestNow()).told;
  if (method === 'configHeld') return (copy ?? await configDigestNow()).held;
  throw new Error(`unexpected rpc ${method}`);
}

/** A plain connection to the clone with its own application_name (psql, another machine's writer). */
function connection(applicationName: string): ReturnType<typeof postgres> {
  const sql = postgres(url(), { max: 1, connection: { application_name: applicationName }, onnotice: () => undefined });
  sockets.push(sql);
  return sql;
}

const databaseName = async (): Promise<string> => (await engine.executeRaw<{ name: string }>('SELECT current_database()::text AS name'))[0]!.name;

async function backends(app: string): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1 AND datname = current_database()`, [app]);
  return row!.n;
}

/** Ends a connection and waits until its backend is gone (a backend's statistics are flushed when it exits). */
async function finish(sql: ReturnType<typeof postgres>, app: string): Promise<void> {
  await sql.end({ timeout: 5 });
  sockets.splice(sockets.indexOf(sql), 1);
  for (let i = 0; i < 100 && await backends(app) > 0; i++) await new Promise((r) => setTimeout(r, 100));
  expect(await backends(app)).toBe(0);
}

/** A foreign transaction that has inserted a row and holds it open until `release()`. */
async function holdWrite(app: string, key: string): Promise<{ release: () => Promise<void>; sql: ReturnType<typeof postgres> }> {
  const sql = connection(app);
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let started!: () => void;
  const open = new Promise<void>((r) => { started = r; });
  const tx = sql.begin(async (t) => { await t`INSERT INTO config (key, value) VALUES (${key}, '1') ON CONFLICT (key) DO NOTHING`; started(); await held; });
  await open;
  return { sql, release: async () => { release(); await tx; } };
}

/** The rpc a serving process holds to its follow child: records every call; `onConfirm` runs inside the `confirmSeal` call, `onCommit` inside `commitSeal`. */
function fakeRpc(token: string | null, onConfirm?: (args: Record<string, unknown>) => Promise<void>, onCommit?: () => Promise<void>) {
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const rpc = (async (method: string, args: Record<string, unknown> = {}) => {
    // The seal's config comparison asks the copy (copyRpc); it is not one of the calls these tests pin.
    if (configQuestion(method, args)) return copyRpc(method, args);
    calls.push({ method, args });
    if (method === 'state') return { pending_seal: { db_at: token } };
    if (method === 'confirmSeal') await onConfirm?.(args);
    if (method === 'commitSeal') { await onCommit?.(); return { confirmed: true }; }
    return {};
  }) as never;
  return { calls, rpc };
}

/**
 * The seal check as a close runs it when its verified point was read just before (seal.ts): the basis, then the seal
 * against it. Every activity refusal is read at the seal itself, before the counters are compared.
 */
async function markNow(d: ReturnType<typeof deps>): Promise<Awaited<ReturnType<typeof sealMark>>> {
  return sealMark(d, await readBasisNow(d));
}
const readBasisNow = (d: ReturnType<typeof deps>): Promise<string | null> => (sealModule as unknown as { readBasis: (d: ReturnType<typeof deps>) => Promise<string | null> }).readBasis(d);

async function sealed(r: ReadSource = reads): Promise<string> {
  const mark = await markNow(deps(r));
  expect(mark).toHaveProperty('token');
  return (mark as { token: string }).token;
}

/** A login role (BYPASSRLS when asked, so its write is not stopped by row security) with the given grants and no route to record evidence; dropped with its privileges. */
async function throwawayRole(grants: string[], bypassRls = false, attributes = ''): Promise<{ role: string; connect: (app: string) => ReturnType<typeof postgres>; drop: () => Promise<void> }> {
  const role = `seal_tok_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
  const phrase = ['gbtest', role].join('_'); // the throwaway role's login phrase, built from its own name
  await engine.executeRaw(`CREATE ROLE ${role} LOGIN PASSWORD '${phrase}'${bypassRls ? ' BYPASSRLS' : ''}${attributes ? ` ${attributes}` : ''}`);
  for (const g of grants) await engine.executeRaw(g.replace(/\$ROLE/g, role));
  return {
    role,
    connect: (app) => {
      const u = new URL(url());
      u.username = role;
      Object.assign(u, { password: phrase });
      const sql = postgres(u.toString(), { max: 1, connection: { application_name: app }, onnotice: () => undefined });
      sockets.push(sql);
      return sql;
    },
    drop: async () => {
      await engine.executeRaw(`DROP OWNED BY ${role}`).catch(() => undefined);
      await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    },
  };
}

/** Everything a brain needs for a seal check: a probe relation, installed hooks, and a seed record that names the relations the seed copied. */
async function prepare(): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-seal-token-'));
  dirs.push(dir);
  copy = null;
  copyFails = false;
  await engine.executeRaw('CREATE TABLE seal_probe_rel (id int PRIMARY KEY)');
  await installWriterHooks(engine, dir);
  const present = new Set((await engine.executeRaw<{ name: string }>(`SELECT relname::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = current_schema() AND c.relkind = 'r'`)).map((r) => r.name));
  const relations: SeedRecord['relations'] = {};
  for (const name of ['sources', 'config', 'pages', 'seal_probe_rel', 'relation_from_an_older_schema']) {
    relations[name] = present.has(name) ? { rows_read: 0, imported: 0, skipped: 0, dropped: 0, unmapped_columns: [] } : { rows_read: 0, imported: 0, skipped: 0, dropped: 0, unmapped_columns: [], absent: true };
  }
  writeSeedRecord(dir, { version: SEED_RECORD_VERSION, seed_id: 'seed-token', started_at: 'x', finished_at: 'x', primary_engine: 'postgres', relations, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true });
  reads = openReadSource(engine);
  sources.push(reads);
}

const teardown = async (): Promise<void> => {
  for (const s of sockets.splice(0)) await s.end({ timeout: 5 }).catch(() => undefined);
  for (const r of sources.splice(0)) await r.close().catch(() => undefined);
  await close();
  for (const x of dirs.splice(0)) rmSync(x, { recursive: true, force: true });
};

d('the seal change token on Postgres', () => {
  beforeAll(async () => { assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!); template = await persistencePostgresTemplate(process.env.DATABASE_URL!); }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); await prepare(); }, 60_000);
  afterEach(teardown, 60_000);

  /**
   * Hole 1 (strict basis): the close seals only the counters read at the point the follower's state was proven from (the
   * basis, read just before a full pass started), never a fresh reading that may already include a write the follower
   * never saw. `readBasis` is reached through the module, so a build without it fails these tests on their assertions.
   */
  const readBasis = async (r: ReadSource = reads): Promise<string | null> => {
    const fn = (sealModule as unknown as { readBasis?: (d: ReturnType<typeof deps>) => Promise<string | null> }).readBasis;
    expect(typeof fn).toBe('function');
    return fn!(deps(r));
  };
  const sealAt = (basis: string | null, r: ReadSource = reads) =>
    (sealModule.sealMark as unknown as (d: ReturnType<typeof deps>, basis: string | null) => ReturnType<typeof sealMark>)(deps(r), basis);

  test('a foreign write after the verified point, from a writer that has disconnected, is refused at close (writes_since_verified), though the database is quiet again', async () => {
    const basis = await readBasis();
    expect(typeof basis).toBe('string');
    const sql = connection('psql-after-basis');
    await sql`INSERT INTO seal_probe_rel (id) VALUES (101)`;
    await finish(sql, 'psql-after-basis'); // gone, its counters flushed: nothing but the counters shows the write now
    expect(await sealAt(basis)).toEqual({ refused: 'writes_since_verified' });
  }, 60_000);

  test('a write by this process after the verified point refuses the seal too (the cost of the strict rule)', async () => {
    const basis = await readBasis();
    await engine.withReservedConnection(async (conn) => {
      await conn.executeRaw(`INSERT INTO seal_probe_rel (id) VALUES (102)`);
      await conn.executeRaw('SELECT pg_stat_force_next_flush()'); // its counters are flushed when it goes idle
      await conn.executeRaw('SELECT 1');
    });
    expect(await sealAt(basis)).toEqual({ refused: 'writes_since_verified' });
  }, 60_000);

  test('with no verified point the close does not seal (no_verified_mark)', async () => {
    expect(await sealAt(null)).toEqual({ refused: 'no_verified_mark' });
  }, 60_000);

  test('a basis or token of the previous version is refused (mark_unreadable): it may have absorbed a foreign write', async () => {
    const basis = await readBasis();
    const previous = JSON.stringify({ ...(JSON.parse(basis!) as Record<string, unknown>), v: 2 });
    expect(await sealAt(previous)).toEqual({ refused: 'mark_unreadable' });
    expect(await quietSince(deps(), previous)).toEqual({ ok: false, reason: 'mark_unreadable' });
    expect(await sealAt('not a mark')).toEqual({ refused: 'mark_unreadable' });
  }, 60_000);

  test('control: nothing written since the verified point seals, and the token is the basis itself', async () => {
    const basis = await readBasis();
    expect(typeof basis).toBe('string');
    expect(await sealAt(basis)).toEqual({ token: basis! });
    expect(await quietSince(deps(), basis)).toEqual({ ok: true });
  }, 60_000);

  // The relations every session writes just by running: settings, the consumer heartbeat, the notifier lease, and the writer
  // evidence the hooks add for each write. None is brain content, so a session that wrote only these has nothing to
  // re-verify (seal.ts `SEAL_BOOKKEEPING_RELATIONS`). The seal's relation list is what the seed copied, so these tests
  // seed a record that names them (a brain whose seed plan names one is the case that matters).
  const BOOKKEEPING = ['config', 'persistence_consumers', 'sync_notifier_leases', 'engine_writer_sessions', 'engine_writer_observations'];
  const seedNaming = (names: string[]): void => {
    const seed = readSeedRecord(dir)!;
    const relations = { ...seed.relations };
    for (const name of names) relations[name] = { rows_read: 0, imported: 0, skipped: 0, dropped: 0, unmapped_columns: [] };
    writeSeedRecord(dir, { ...seed, relations });
  };
  /** What a running session writes to the bookkeeping relations, from a connection that has gone by the time the seal is read. */
  async function bookkeepingSession(app: string, alsoWrite?: string): Promise<void> {
    const sql = connection(app);
    await sql`INSERT INTO config (key, value) VALUES ('session-bookkeeping', '1') ON CONFLICT (key) DO UPDATE SET value = '1'`;
    await sql`INSERT INTO persistence_consumers (host_id, pid, nonce, kind, mode, started_at, renewed_at, host_json_path, persistence_home, version)
      VALUES (gen_random_uuid(), 4242, 'seal-bookkeeping', 'serve', 'full', now(), now(), '/seal/host.json', '/seal', '0.60.100.0')`;
    await sql`INSERT INTO sync_notifier_leases (host_id, owner_id, resident_kind, pid, expires_at) VALUES ('seal-bookkeeping-host', 'owner-1', 'serve', 4242, now() + interval '1 hour')`;
    // What a wrapped session's writer observer records about itself (the hooks add the sessions row on their own).
    await sql`INSERT INTO engine_writer_observations (host_id, application_name, process_kind, gbrain_version) VALUES ('seal-bookkeeping-host', ${app}, 'serve', '0.60.100.0')`;
    if (alsoWrite) await sql.unsafe(alsoWrite);
    await finish(sql, app);
  }
  const countersOf = (basis: string, name: string): string => JSON.stringify(Object.entries((JSON.parse(basis) as { rels: Record<string, Record<string, unknown> | null> }).rels[name] ?? {}).filter(([k]) => ['ins', 'upd', 'del'].includes(k)));

  test('a session that wrote only the bookkeeping relations seals, and the next start accepts the seal', async () => {
    seedNaming(BOOKKEEPING);
    const basis = (await readBasis())!;
    expect(typeof basis).toBe('string');
    await bookkeepingSession('psql-bookkeeping');
    // The test cannot pass for the wrong reason: the counters of all five relations did move since the basis.
    const after = (await readBasis())!;
    for (const name of BOOKKEEPING) expect([name, countersOf(after, name)]).not.toEqual([name, countersOf(basis, name)]);
    expect(await sealAt(basis)).toEqual({ token: basis });
    expect(await quietSince(deps(), basis)).toEqual({ ok: true });
  }, 60_000);

  test('control: the same session that also wrote a relation the seal counts is still refused (writes_since_verified)', async () => {
    seedNaming(BOOKKEEPING);
    const basis = (await readBasis())!;
    await bookkeepingSession('psql-bookkeeping-and-more', 'INSERT INTO seal_probe_rel (id) VALUES (7)');
    expect(await sealAt(basis)).toEqual({ refused: 'writes_since_verified' });
  }, 60_000);

  test('the bookkeeping relations are named once, in one exported constant', () => {
    const names = (sealModule as unknown as { SEAL_BOOKKEEPING_RELATIONS?: readonly string[] }).SEAL_BOOKKEEPING_RELATIONS;
    expect([...(names ?? [])].sort()).toEqual([...BOOKKEEPING].sort());
  });

  // `config` also holds real settings (access.owner_member, ...). Its counter is not counted, so what stands between a
  // disconnected foreign writer's change and a seal is the comparison of every config row with the copy's (seal.ts
  // `config_differs`), read in a snapshot opened after the check's activity read.
  describe('config_differs', () => {
    const setting = "INSERT INTO config (key, value) VALUES ('access.owner_member', 'alice') ON CONFLICT (key) DO UPDATE SET value = 'alice'";
    /** A seeded setting, the basis, and the copy as it stands then; then `write` runs from a connection that is gone before the seal is read. */
    async function foreignConfigWrite(app: string, write: string): Promise<string> {
      await engine.executeRaw(setting);
      const basis = (await readBasis())!;
      expect(typeof basis).toBe('string');
      await copyNow();
      const sql = connection(app);
      await sql.unsafe(write);
      await finish(sql, app);
      // The test cannot pass for the wrong reason: Postgres's config no longer matches the copy.
      expect(await configDigestNow()).not.toEqual(copy!);
      return basis;
    }

    test('a changed value is refused at close and at the next start (config_differs)', async () => {
      const basis = await foreignConfigWrite('psql-config-changed', "UPDATE config SET value = 'mallory' WHERE key = 'access.owner_member'");
      expect(await sealAt(basis)).toEqual({ refused: 'config_differs' });
      expect(await quietSince(deps(), basis)).toEqual({ ok: false, reason: 'config_differs' });
    }, 60_000);

    test('an added key is refused at close and at the next start (config_differs)', async () => {
      const basis = await foreignConfigWrite('psql-config-added', "INSERT INTO config (key, value) VALUES ('access.owner_reads_restricted', 'true')");
      expect(await sealAt(basis)).toEqual({ refused: 'config_differs' });
      expect(await quietSince(deps(), basis)).toEqual({ ok: false, reason: 'config_differs' });
    }, 60_000);

    test('a deleted key is refused at close and at the next start (config_differs)', async () => {
      const basis = await foreignConfigWrite('psql-config-deleted', "DELETE FROM config WHERE key = 'access.owner_member'");
      expect(await sealAt(basis)).toEqual({ refused: 'config_differs' });
      expect(await quietSince(deps(), basis)).toEqual({ ok: false, reason: 'config_differs' });
    }, 60_000);

    /**
     * Reads whose snapshot is open before a foreign setting write: right after the check's first snapshot-taking
     * statement (the statistics snapshot clear, which comes before the activity read), a connection writes `write`,
     * commits and is gone. The activity read then sees no writer, and the `config` counter is not counted.
     */
    function writeAfterSnapshot(app: string, write: string): { reads: ReadSource; fired: () => boolean } {
      let fired = false;
      const racing: ReadSource = {
        pauseMs: reads.pauseMs, close: async () => {},
        read: (fn, opts) => reads.read((tx, query, marks) => fn(tx, (async (text: string, params?: unknown[]) => {
          const out = await (query as (t: string, p?: unknown[]) => Promise<unknown>)(text, params);
          if (!fired && text.includes('pg_stat_clear_snapshot')) {
            fired = true;
            const sql = connection(app);
            await sql.unsafe(write);
            await finish(sql, app);
          }
          return out;
        }) as typeof query, marks), opts),
      };
      return { reads: racing, fired: () => fired };
    }

    test('a setting committed by a connection that is gone after the check opened its snapshot is refused at close and at the next start (config_differs)', async () => {
      await engine.executeRaw(setting);
      const basis = (await readBasis())!;
      await copyNow();
      const atClose = writeAfterSnapshot('psql-config-after-snapshot-close', "UPDATE config SET value = 'mallory' WHERE key = 'access.owner_member'");
      expect(await sealAt(basis, atClose.reads)).toEqual({ refused: 'config_differs' });
      expect(atClose.fired()).toBe(true);
      await engine.executeRaw(setting);
      await copyNow();
      const atStart = writeAfterSnapshot('psql-config-after-snapshot-start', "UPDATE config SET value = 'mallory' WHERE key = 'access.owner_member'");
      expect(await quietSince(deps(atStart.reads), basis)).toEqual({ ok: false, reason: 'config_differs' });
      expect(atStart.fired()).toBe(true);
    }, 60_000);

    test('a bookkeeping-only session whose config matches the copy still seals, and the next start accepts it', async () => {
      seedNaming(BOOKKEEPING);
      await engine.executeRaw(setting);
      const basis = (await readBasis())!;
      await bookkeepingSession('psql-config-matching');
      await copyNow(); // the follower applied the session's own config write
      expect(await sealAt(basis)).toEqual({ token: basis });
      expect(await quietSince(deps(), basis)).toEqual({ ok: true });
    }, 60_000);

    test('the same session refuses while the copy has not yet applied its config write: it fails closed and costs a full pass', async () => {
      seedNaming(BOOKKEEPING);
      await engine.executeRaw(setting);
      const basis = (await readBasis())!;
      await copyNow();
      await bookkeepingSession('psql-config-unapplied');
      expect(await sealAt(basis)).toEqual({ refused: 'config_differs' });
    }, 60_000);

    test('a child that does not answer fails closed (read_failed)', async () => {
      const basis = (await readBasis())!;
      copyFails = true;
      expect(await sealAt(basis)).toEqual({ refused: 'read_failed' });
      expect(await quietSince(deps(), basis)).toEqual({ ok: false, reason: 'read_failed' });
    }, 60_000);

    test('a counted write is still named by its own reason: the config comparison runs last', async () => {
      const basis = (await readBasis())!;
      await copyNow();
      const sql = connection('psql-config-order');
      await sql`INSERT INTO seal_probe_rel (id) VALUES (105)`;
      await sql`INSERT INTO config (key, value) VALUES ('order-check', '1')`;
      await finish(sql, 'psql-config-order');
      expect(await sealAt(basis)).toEqual({ refused: 'writes_since_verified' });
    }, 60_000);

    // The copy is asked for its digest before the database's rows are read, so a config write that commits while the child
    // answers is in the rows the read then takes. The copy never applied it, so the second confirmation read refuses and
    // the seal is revoked instead of committed. Every later check also compares the two again, and refuses.
    test('a config write that lands while the child answers the second confirmation digest revokes the seal instead of committing it', async () => {
      await engine.executeRaw(setting);
      const basis = (await readBasis())!;
      await copyNow();
      let digestCalls = 0;
      const { calls, rpc: fake } = fakeRpc(basis);
      const inner = fake as unknown as (method: string, args: Record<string, unknown>) => Promise<unknown>;
      const rpc = (async (method: string, args: Record<string, unknown> = {}) => {
        if (method === 'configHeld' && ++digestCalls === 2) {
          const answer = await inner(method, args); // the copy as it stood before the write
          const sql = connection('psql-config-in-window');
          await sql.unsafe("UPDATE config SET value = 'mallory' WHERE key = 'access.owner_member'");
          await finish(sql, 'psql-config-in-window');
          return answer;
        }
        return inner(method, args);
      }) as never;
      expect(await confirmSeal({ ...deps(), rpc })).toEqual({ doubt: null });
      expect(calls.map((c) => c.method)).toEqual(['state', 'confirmSeal', 'revokeSeal']); // revoked, and never committed
      expect(calls[2]!.args).toEqual({ reason: 'config_differs' });
      expect(digestCalls).toBe(2);
      expect(await configDigestNow()).not.toEqual(copy!); // the copy never applied it
      expect(await sealAt(basis)).toEqual({ refused: 'config_differs' });
      expect(await quietSince(deps(), basis)).toEqual({ ok: false, reason: 'config_differs' });
    }, 60_000);

    // A setting that a connection commits after the second confirmation read and before the commit is in neither read:
    // the copy never applied it, and the child's commit re-read compares the store with itself. So after the commit the
    // serving process reads the database's settings once more, in a fresh snapshot, against the copy's answers asked
    // just before, and revokes the committed seal on any difference (invalid, with a full obligation).
    describe('a setting written after the second confirmation read and before the commit', () => {
      /** The seeded setting, the basis and the copy as it stands; `write` runs from a connection that is gone before the commit returns. */
      async function confirmOver(write: string): Promise<{ basis: string; outcome: Awaited<ReturnType<typeof confirmSeal>>; calls: Array<{ method: string; args: Record<string, unknown> }> }> {
        await engine.executeRaw(setting);
        const basis = (await readBasis())!;
        await copyNow();
        const { calls, rpc } = fakeRpc(basis, undefined, async () => {
          const sql = connection('psql-config-before-commit');
          await sql.unsafe(write);
          await finish(sql, 'psql-config-before-commit');
        });
        const outcome = await confirmSeal({ ...deps(), rpc });
        return { basis, outcome, calls };
      }

      test('a changed value revokes the committed seal (config_differs)', async () => {
        const { basis, outcome, calls } = await confirmOver("UPDATE config SET value = 'mallory' WHERE key = 'access.owner_member'");
        expect(await configDigestNow()).not.toEqual(copy!); // the test cannot pass for the wrong reason: the copy never applied it
        expect(calls.map((c) => c.method)).toEqual(['state', 'confirmSeal', 'commitSeal', 'revokeSeal']);
        expect(calls[3]!.args).toEqual({ reason: 'config_differs' });
        expect(outcome).toEqual({ doubt: null }); // revoked and acknowledged: no basis is carried
        expect(await quietSince(deps(), basis)).toEqual({ ok: false, reason: 'config_differs' });
      }, 60_000);

      test('control: the same write with no settings difference keeps the commit (no revoke)', async () => {
        const { basis, outcome, calls } = await confirmOver("UPDATE config SET value = 'alice' WHERE key = 'access.owner_member'");
        expect(await configDigestNow()).toEqual(copy!); // a write ran, and the settings still match the copy
        expect(calls.map((c) => c.method)).toEqual(['state', 'confirmSeal', 'commitSeal']);
        expect(outcome).toEqual({ doubt: null, basis });
      }, 60_000);
    });

    // The serving process writes a setting of its own at start (the persistence consumer's compaction record). Its follower
    // has not sent that write to the copy when the next session's confirmation reads the copy, so the two differ for a moment.
    describe('a setting this process wrote that the copy has not applied yet', () => {
      const compaction = "INSERT INTO config (key, value) VALUES ('persistence.maintenance.last_compaction', '{\"at\":1}') ON CONFLICT (key) DO UPDATE SET value = '{\"at\":1}'";
      /** The seeded setting, the basis, the copy as it stands, then the process's own write: the copy is behind by exactly that row. */
      async function ownWriteBehind(): Promise<string> {
        await engine.executeRaw(setting);
        const basis = (await readBasis())!;
        await copyNow();
        await engine.executeRaw(compaction);
        expect(await configDigestNow()).not.toEqual(copy!); // the test cannot pass for the wrong reason
        return basis;
      }
      afterEach(async () => { await engine.executeRaw("DELETE FROM config WHERE key = 'persistence.maintenance.last_compaction'"); });

      test('is waited for once, and the seal is confirmed and committed', async () => {
        const basis = await ownWriteBehind();
        const { calls, rpc } = fakeRpc(basis);
        let settled = 0;
        const d = { ...deps(), rpc, settle: async () => { settled++; await copyNow(); } }; // the follower catches the copy up
        expect(await confirmSeal(d)).toEqual({ doubt: null, basis });
        expect(calls.map((c) => c.method)).toEqual(['state', 'confirmSeal', 'commitSeal']);
        expect(calls[1]!.args).toEqual({ db_at: basis, ok: true, reason: null });
        expect(settled).toBe(1);
      }, 60_000);

      test('still refuses when the copy has not caught up after the wait (fail closed)', async () => {
        const basis = await ownWriteBehind();
        const { calls, rpc } = fakeRpc(basis);
        const d = { ...deps(), rpc, settle: async () => undefined }; // the follower did not apply it in time
        expect(await confirmSeal(d)).toEqual({ doubt: null });
        expect(calls.map((c) => c.method)).toEqual(['state', 'confirmSeal']);
        expect(calls[1]!.args).toEqual({ db_at: basis, ok: false, reason: 'config_differs' });
      }, 60_000);
    });

    // The copy's config is read in pages of 1,000 keys: a brain with more keys than a page must still seal when the copy
    // matches, and a change on the last page must still be refused at both boundaries.
    test('a config with more keys than one page seals when it matches the copy, and a change on the last page is refused', async () => {
      await engine.executeRaw("INSERT INTO config (key, value) SELECT 'zz.page.' || lpad(g::text, 5, '0'), g::text FROM generate_series(1, 2500) g");
      const basis = (await readBasis())!;
      await copyNow();
      expect(copy!.rows).toBeGreaterThan(2_000);
      expect(await sealAt(basis)).toEqual({ token: basis });
      expect(await quietSince(deps(), basis)).toEqual({ ok: true });
      const sql = connection('psql-config-last-page');
      await sql.unsafe("UPDATE config SET value = 'changed' WHERE key = 'zz.page.02500'");
      await finish(sql, 'psql-config-last-page');
      expect(await sealAt(basis)).toEqual({ refused: 'config_differs' });
      expect(await quietSince(deps(), basis)).toEqual({ ok: false, reason: 'config_differs' });
    }, 60_000);
  });

  test('control: nothing changed, the seal is confirmed and no revoke follows', async () => {
    const token = await sealed();
    expect(await quietSince(deps(), token)).toEqual({ ok: true });
    const { calls, rpc } = fakeRpc(token);
    await confirmSeal({ ...deps(), rpc });
    // The commit is sent only after the second read was quiet too.
    expect(calls.map((c) => c.method)).toEqual(['state', 'confirmSeal', 'commitSeal']);
    expect(calls[1]!.args).toEqual({ db_at: token, ok: true, reason: null });
    // The commit hands back the store settings digest the second read compared (the copy mirrors Postgres here).
    expect(calls[2]!.args).toEqual({ db_at: token, held: (await configDigestNow()).held });
  }, 60_000);

  /**
   * The write-capture reader (pg-capture.ts) opens its own one-connection pool, with this process's connection name, and
   * ticks every 250 ms, so its backend is never idle for the seal's settle window. Master had no reader, and a quiet
   * session confirmed its seal without a full pass. The seal leaves that connection out only by the pid its driver holds,
   * and only while it is this process's live reader of the primary; any other connection still blocks the seal.
   */
  describe("this process's write-capture reader", () => {
    const TICKS = "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND query LIKE '/* shadow capture tick */%' AND pid <> pg_backend_pid()";
    const tickPids = async (): Promise<number[]> => (await engine.executeRaw<{ pid: number }>(TICKS)).map((r) => Number(r.pid));
    /** Waits until exactly one backend runs the reader's tick other than `not`, and returns its pid. */
    const tickingPid = async (not?: number): Promise<number> => {
      for (let i = 0; i < 200; i++) {
        const pids = (await tickPids()).filter((pid) => pid !== not);
        if (pids.length === 1) return pids[0]!;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error('the capture reader never ticked');
    };
    /**
     * As a second session runs it: the capture is installed, the previous session sealed with no reader open (a close
     * shuts its reader before the seal), and this session's reader is open and ticking when its confirm runs.
     */
    const sealedThenTicking = async (): Promise<{ token: string; pid: number }> => {
      await installCaptureHooks(engine, dir);
      const token = await sealed();
      await captureReader(engine).start();
      return { token, pid: await tickingPid() };
    };
    /** `r` with `hook` run once, just before the seal's activity read (after the read named this process's connections). */
    const beforeActivity = (r: ReadSource, hook: () => Promise<void>): ReadSource => {
      let ran = false;
      return {
        pauseMs: r.pauseMs,
        close: () => r.close(),
        read: (fn, opts) => r.read((tx, query, marks) => fn(tx, (async (sql: string, params?: unknown[]) => {
          if (!ran && sql.includes(') AS recent,')) { ran = true; await hook(); }
          return query(sql as never, params as never);
        }) as never, marks), opts),
      };
    };
    afterEach(async () => { await closeCaptureReaders(); }, 30_000);

    test('an open, ticking capture reader does not refuse a quiet seal confirm (master: a quiet session confirms the seal without a full pass)', async () => {
      const { token } = await sealedThenTicking();
      expect(await quietSince(deps(), token)).toEqual({ ok: true });
      const { calls, rpc } = fakeRpc(token);
      expect(await confirmSeal({ ...deps(), rpc })).toEqual({ doubt: null, basis: token });
      expect(calls.map((c) => c.method)).toEqual(['state', 'confirmSeal', 'commitSeal']);
      expect(calls[1]!.args).toEqual({ db_at: token, ok: true, reason: null });
    }, 60_000);

    test('a reader that reconnects (a new backend pid) during the confirm still refuses it: the trust is proven by pid, not by the name', async () => {
      const { token, pid: first } = await sealedThenTicking();
      // The reader's backend ends between the read that named this process's connections and the activity read; its next
      // tick reconnects with a new pid and the same name. The pid proven before the read is no longer the pool's.
      const r = beforeActivity(reads, async () => {
        await engine.executeRaw('SELECT pg_terminate_backend($1)', [first]);
        await tickingPid(first);
      });
      const { calls, rpc } = fakeRpc(token);
      expect(await confirmSeal({ ...deps(r), rpc })).toEqual({ doubt: null });
      expect(calls.map((c) => c.method)).toEqual(['state', 'confirmSeal']);
      expect(calls[1]!.args).toEqual({ db_at: token, ok: false, reason: 'own_backends_unproven' });
    }, 60_000);

    test('control: another pool with the same connection name, running the same tick, still refuses the seal while the reader is open', async () => {
      const { token, pid: reader } = await sealedThenTicking();
      const impostor = new PostgresEngine();
      await impostor.connect({ engine: 'postgres', database_url: url(), poolSize: 1 });
      let stop = false;
      const loop = (async () => { while (!stop) { await impostor.executeRaw('/* shadow capture tick */ SELECT pg_current_snapshot()::text AS snap').catch(() => undefined); await new Promise((x) => setTimeout(x, 100)); } })();
      try {
        expect((await tickingPid(reader))).not.toBe(reader);
        const { calls, rpc } = fakeRpc(token);
        await confirmSeal({ ...deps(), rpc });
        expect(calls[1]!.args).toEqual({ db_at: token, ok: false, reason: 'other_backend_recent' });
      } finally { stop = true; await loop; await impostor.disconnect(); }
    }, 60_000);
  });

  test('a commit the child does not acknowledge is revoked (seal_commit_unacknowledged): a lost answer does not prove it was not applied', async () => {
    const token = await sealed();
    const { calls, rpc } = fakeRpc(token, undefined, async () => { throw new Error('timeout'); });
    expect(await confirmSeal({ ...deps(), rpc, revokeRetryMs: [0] })).toEqual({ doubt: null });
    expect(calls.map((c) => c.method)).toEqual(['state', 'confirmSeal', 'commitSeal', 'revokeSeal']);
    expect(calls[3]!.args).toEqual({ reason: 'seal_commit_unacknowledged' });
  }, 60_000);

  test('a writer that is still connected is refused at the seal, though its session row is old and not the newest', async () => {
    const app = 'psql-writer-s4';
    const w = connection(app);
    await w`INSERT INTO config (key, value) VALUES ('s4', '1') ON CONFLICT (key) DO UPDATE SET value = '1'`;
    await engine.executeRaw(`UPDATE engine_writer_sessions SET last_seen = now() - interval '20 minutes' WHERE application_name = $1`, [app]);
    await engine.executeRaw(`INSERT INTO engine_writer_sessions (application_name, client_addr, backend_pid, last_seen) VALUES ('psql-ghost-s4', 'local', 0, now() + interval '1 hour')`);
    expect(await markNow(deps())).toEqual({ refused: 'other_writer_live' });
    await finish(w, app);
  }, 60_000);

  test('a role with no way to record evidence is refused at the seal', async () => {
    const r = await throwawayRole(['GRANT INSERT ON config TO $ROLE'], true);
    try {
      expect(await markNow(deps())).toEqual({ refused: 'uncovered_writer_role' });
    } finally { await r.drop(); }
  }, 60_000);

  test('a write by a role that appeared after the seal and is gone again is caught by the counters', async () => {
    const token = await sealed();
    const r = await throwawayRole(['GRANT INSERT ON seal_probe_rel TO $ROLE'], true);
    const app = 'psql-role-writer';
    try {
      const sql = r.connect(app);
      await sql`INSERT INTO seal_probe_rel (id) VALUES (103)`;
      await finish(sql, app);
    } finally { await r.drop(); }
    expect(await quietSince(deps(), token)).toEqual({ ok: false, reason: 'writes_since_seal' });
  }, 60_000);

  /** Both evidence tables locked (each on its own connection), a foreign write commits unrecorded; the locks are released. */
  async function unrecordedWrite(app: string): Promise<ReturnType<typeof postgres>> {
    const writer = connection(app);
    const lockers = ['psql-lock-sessions', 'psql-lock-gaps'].map((a) => ({ app: a, sql: connection(a) }));
    let releaseAll!: () => void;
    const held = new Promise<void>((r) => { releaseAll = r; });
    const tables = ['engine_writer_sessions', 'engine_writer_coverage_gaps'];
    const ready = lockers.map(({ sql }, i) => new Promise<void>((resolve) => {
      sql.begin(async (t) => { await t.unsafe(`LOCK TABLE ${tables[i]} IN ACCESS EXCLUSIVE MODE`); resolve(); await held; }).catch(() => undefined);
    }));
    await Promise.all(ready);
    const [granted] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.mode = 'AccessExclusiveLock' AND l.granted AND c.relname = ANY($1)`, [tables]);
    expect(granted!.n).toBe(2);
    await writer`INSERT INTO seal_probe_rel (id) VALUES (104) ON CONFLICT (id) DO NOTHING`;
    releaseAll();
    for (const l of lockers) await finish(l.sql, l.app);
    return writer;
  }

  test('a write that no evidence table recorded (both locked), from a writer that has disconnected, is caught by the counters', async () => {
    const token = await sealed();
    const writer = await unrecordedWrite('psql-writer-s5b');
    await finish(writer, 'psql-writer-s5b');
    expect(await quietSince(deps(), token)).toEqual({ ok: false, reason: 'writes_since_seal' });
  }, 60_000);

  test('the same write from a writer that is still connected is refused too: its statistics may not be flushed yet', async () => {
    const token = await sealed();
    const writer = await unrecordedWrite('psql-writer-s5c');
    expect(await quietSince(deps(), token)).toEqual({ ok: false, reason: 'other_backend_recent' });
    await finish(writer, 'psql-writer-s5c');
  }, 60_000);

  test('a write still open while the quiet check runs is refused, and the seal is never confirmed on it', async () => {
    const token = await sealed();
    const open = await holdWrite('psql-writer-s6', 's6');
    const { calls, rpc } = fakeRpc(token, async () => { await open.release(); });
    try {
      await confirmSeal({ ...deps(), rpc });
    } finally { await open.release().catch(() => undefined); }
    const confirms = calls.filter((c) => c.method === 'confirmSeal');
    expect(confirms.map((c) => c.args)).toEqual([{ db_at: token, ok: false, reason: 'other_writer_open' }]);
  }, 60_000);

  test('a write that opens after the quiet check but before the child took the confirmation revokes it', async () => {
    const token = await sealed();
    let open: Awaited<ReturnType<typeof holdWrite>> | null = null;
    const { calls, rpc } = fakeRpc(token, async (args) => { if (args.ok === true) open = await holdWrite('psql-writer-revoke', 'revoke'); });
    try {
      await confirmSeal({ ...deps(), rpc });
    } finally { await (open as Awaited<ReturnType<typeof holdWrite>> | null)?.release().catch(() => undefined); }
    expect(calls.map((c) => c.method)).toEqual(['state', 'confirmSeal', 'revokeSeal']); // revoked, and never committed
    expect(calls[2]!.args).toEqual({ reason: 'other_writer_open' });
  }, 60_000);

  /**
   * A reading role that is not a superuser and lacks pg_read_all_stats (a hosted database's app role): another role's
   * pg_stat_activity row shows its pid, usesysid, usename and application_name, but state, backend_xid, state_change
   * and backend_type are NULL (measured on PostgreSQL 16 and 17). The read runs under SET LOCAL ROLE to that role.
   */
  async function unprivilegedReads(): Promise<{ reads: ReadSource; drop: () => Promise<void> }> {
    const role = `seal_rd_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
    await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN BYPASSRLS`); // the read turns row security off, as the brain owner may
    await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`);
    const wrapped: ReadSource = { pauseMs: reads.pauseMs, close: async () => {}, read: (fn) => reads.read(async (tx, query, marks) => { await query(`SET LOCAL ROLE ${role}`); return fn(tx, query, marks); }) };
    return { reads: wrapped, drop: async () => { await engine.executeRaw(`DROP OWNED BY ${role}`).catch(() => undefined); await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined); } };
  }

  test('a connected idle session of a role that cannot write a copied relation (a monitoring agent) does not refuse, seen or hidden', async () => {
    const monitor = await throwawayRole([]);
    const hidden = await unprivilegedReads();
    try {
      const app = 'monitor-agent';
      const sql = monitor.connect(app);
      await sql`SELECT 1`; // idle from now on, well inside the settle window
      expect(await backends(app)).toBe(1);
      const seen = await markNow(deps()); // read as a superuser: the session is visible and idle for under a minute
      expect(seen).not.toHaveProperty('refused');
      const token = (seen as { token: string }).token;
      expect(await markNow(deps(hidden.reads))).not.toHaveProperty('refused'); // read by a role that cannot see it
      await sql`SELECT 1`;
      expect(await quietSince(deps(), token)).toEqual({ ok: true });
      await finish(sql, app);
    } finally { await hidden.drop(); await monitor.drop(); }
  }, 60_000);

  test('a session hidden from the reading role, of a role that can write a copied relation, is refused while its write is open', async () => {
    const writer = await throwawayRole(['GRANT INSERT ON config TO $ROLE', 'GRANT INSERT ON engine_writer_coverage_gaps TO $ROLE', 'GRANT INSERT, UPDATE ON engine_writer_sessions TO $ROLE', 'GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO $ROLE'], true);
    const hidden = await unprivilegedReads();
    try {
      expect(await markNow(deps(hidden.reads))).not.toHaveProperty('refused'); // the role alone is covered: no refusal yet
      const app = 'hidden-writer';
      const sql = writer.connect(app);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let started!: () => void;
      const open = new Promise<void>((r) => { started = r; });
      const tx = sql.begin(async (t) => { await t`INSERT INTO config (key, value) VALUES ('hidden-open', '1')`; started(); await held; });
      await open;
      try {
        expect(await markNow(deps(hidden.reads))).toEqual({ refused: 'other_backend_unseen' });
      } finally { release(); await tx; }
      await finish(sql, app);
    } finally { await hidden.drop(); await writer.drop(); }
  }, 60_000);

  test('a hidden NOINHERIT login that can SET ROLE to a writer role, holding an uncommitted INSERT as that role, is refused at the seal and at the check', async () => {
    // The login itself has no privilege on any table; the NOLOGIN role it can switch to writes config and has every
    // route to record evidence, so no role is uncovered. pg_stat_activity names the login, not the role it switched to.
    const target = `seal_tgt_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
    await engine.executeRaw(`CREATE ROLE ${target} NOLOGIN BYPASSRLS`);
    for (const g of ['GRANT INSERT ON config TO $ROLE', 'GRANT INSERT ON engine_writer_coverage_gaps TO $ROLE', 'GRANT INSERT, UPDATE ON engine_writer_sessions TO $ROLE', 'GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO $ROLE']) await engine.executeRaw(g.replace(/\$ROLE/g, target));
    const login = await throwawayRole([`GRANT ${target} TO $ROLE`], false, 'NOINHERIT');
    const hidden = await unprivilegedReads();
    try {
      const token = await sealed(hidden.reads); // nobody connected yet: the reachable role is covered, so no refusal
      const app = 'hidden-set-role-writer';
      const sql = login.connect(app);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let started!: () => void;
      const open = new Promise<void>((r) => { started = r; });
      const tx = sql.begin(async (t) => { await t.unsafe(`SET LOCAL ROLE ${target}`); await t`INSERT INTO config (key, value) VALUES ('hidden-set-role-open', '1')`; started(); await held; });
      await open;
      try {
        expect(await markNow(deps(hidden.reads))).toEqual({ refused: 'other_backend_unseen' });
        expect(await quietSince(deps(hidden.reads), token)).toEqual({ ok: false, reason: 'other_backend_unseen' });
      } finally { release(); await tx; }
      await finish(sql, app);
    } finally {
      await hidden.drop(); await login.drop();
      await engine.executeRaw(`DROP OWNED BY ${target}`).catch(() => undefined);
      await engine.executeRaw(`DROP ROLE IF EXISTS ${target}`).catch(() => undefined);
    }
  }, 60_000);

  // No exemption by connection name: anyone can set application_name. Only connections proven to be the sealing
  // process's own (reserved from its pool while the read runs) are left out of the activity checks.
  test('a visible client that sets the sealing process\'s connection name and holds a write open is refused at the seal (other_writer_open)', async () => {
    const token = await sealed();
    const app = (JSON.parse(token) as { app: string }).app;
    const open = await holdWrite(app, 'same-name-open');
    try {
      expect(await markNow(deps())).toEqual({ refused: 'other_writer_open' });
      expect(await quietSince(deps(), token)).toEqual({ ok: false, reason: 'other_writer_open' });
    } finally { await open.release(); }
  }, 60_000);

  test('a visible client that sets the sealing process\'s connection name and wrote moments ago is refused at the seal (other_writer_live: the hooks recorded it and it is still connected)', async () => {
    const app = (JSON.parse(await sealed()) as { app: string }).app;
    const sql = connection(app);
    await sql`INSERT INTO config (key, value) VALUES ('same-name-recent', '1')`;
    expect(await markNow(deps())).toEqual({ refused: 'other_writer_live' });
    await sql`SELECT 1`; // a read only, moments ago, by a client that never wrote through the hooks: recent
    const reader = connection(app);
    await reader`SELECT 1`;
    await engine.executeRaw(`DELETE FROM engine_writer_sessions WHERE application_name = $1`, [app]); // its row gone: judged on its state alone
    expect(await markNow(deps())).toEqual({ refused: 'other_backend_recent' });
  }, 60_000);

  test('a hidden login that sets the sealing process\'s connection name, holding an uncommitted INSERT, is refused at the seal and at the check, and the seal is never confirmed', async () => {
    const writer = await throwawayRole(['GRANT INSERT ON config TO $ROLE', 'GRANT INSERT ON engine_writer_coverage_gaps TO $ROLE', 'GRANT INSERT, UPDATE ON engine_writer_sessions TO $ROLE', 'GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO $ROLE'], true);
    const hidden = await unprivilegedReads();
    try {
      const token = await sealed(hidden.reads);
      const app = (JSON.parse(token) as { app: string }).app; // the name the sealing process connects with
      const sql = writer.connect(app);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let started!: () => void;
      const open = new Promise<void>((r) => { started = r; });
      const tx = sql.begin(async (t) => { await t`INSERT INTO config (key, value) VALUES ('hidden-same-name-open', '1')`; started(); await held; });
      await open;
      try {
        expect(await markNow(deps(hidden.reads))).toEqual({ refused: 'other_backend_unseen' });
        expect(await quietSince(deps(hidden.reads), token)).toEqual({ ok: false, reason: 'other_backend_unseen' });
        const { calls, rpc } = fakeRpc(token);
        await confirmSeal({ ...deps(hidden.reads), rpc });
        expect(calls.filter((c) => c.method === 'confirmSeal').map((c) => c.args)).toEqual([{ db_at: token, ok: false, reason: 'other_backend_unseen' }]);
        expect(calls.map((c) => c.method)).not.toContain('commitSeal');
      } finally { release(); await tx; }
    } finally { await hidden.drop(); await writer.drop(); }
  }, 60_000);

  test('control: the sealing process\'s own pool connections, just used, are proven its own and still seal, read as the owner and as a role that cannot see them', async () => {
    await Promise.all([1, 2, 3].map((i) => engine.executeRaw(`SELECT pg_sleep(0.05), ${i}`))); // several pool connections, active a moment ago
    expect(await markNow(deps())).toHaveProperty('token');
    const hidden = await unprivilegedReads();
    try {
      await Promise.all([1, 2, 3].map((i) => engine.executeRaw(`SELECT pg_sleep(0.05), ${i}`)));
      expect(await markNow(deps(hidden.reads))).toHaveProperty('token');
    } finally { await hidden.drop(); }
  }, 60_000);

  test('a pool connection another part of the sealing process holds reserved, and wrote through, is proven its own and still seals', async () => {
    // A serving process keeps one pool connection reserved for its whole life (the persistence consumer's idle lane), and
    // that connection wrote through the hooks at startup. It can never be reserved again, yet it is the process's own.
    await engine.withReservedConnection(async (conn) => {
      await conn.executeRaw(`INSERT INTO config (key, value) VALUES ('held-own-lane', '1')`);
      const [{ pid }] = await conn.executeRaw<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const [{ n }] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM engine_writer_sessions WHERE backend_pid = $1', [pid]);
      expect(n).toBe(1); // the hooks recorded it as a writer, and it is still connected
      expect(await markNow(deps())).toHaveProperty('token');
    });
  }, 60_000);

  test('a pool connection of the sealing process still running a statement at the seal is proven its own and does not refuse it', async () => {
    const busy = engine.executeRaw('SELECT pg_sleep(1.5)');
    try {
      await new Promise((r) => setTimeout(r, 300)); // the statement is running: not idle, and not reservable
      expect(await markNow(deps())).toHaveProperty('token');
    } finally { await busy; }
  }, 60_000);

  /**
   * A dual-pool brain (Supabase, or an explicit direct URL): the serving process also holds a separate direct pool, and
   * its persistence heartbeat renews on that lane every 10 s, so at every close a direct connection was used well inside
   * the seal's 61 s settle window. Those connections are the process's own (their pids are held by its direct pool), so
   * they must not refuse the seal; a foreign client must still be refused. The proof reads the direct pool only when it
   * is already open: it never opens one.
   */
  async function useDualPool(): Promise<PostgresEngine> {
    for (const r of sources.splice(0)) await r.close();
    const was = url();
    const db = await databaseName();
    await engine.disconnect(); // the clone's single-pool engine goes away; teardown still drops the database
    const admin = postgres(was, { max: 1, onnotice: () => undefined });
    try {
      for (let i = 0; i < 100 && (await admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${db} AND pid <> pg_backend_pid()`)[0]!.n > 0; i++) await new Promise((r) => setTimeout(r, 100));
    } finally { await admin.end({ timeout: 5 }); }
    const saved = process.env.GBRAIN_DIRECT_DATABASE_URL;
    process.env.GBRAIN_DIRECT_DATABASE_URL = was; // an explicit direct URL to the same server
    const dual = new PostgresEngine();
    try { await dual.connect({ database_url: was, poolSize: 2 }); } finally {
      if (saved === undefined) delete process.env.GBRAIN_DIRECT_DATABASE_URL; else process.env.GBRAIN_DIRECT_DATABASE_URL = saved;
    }
    expect(dual.connectionManager?.isDualPoolActive()).toBe(true);
    engine = dual;
    reads = openReadSource(dual);
    sources.push(reads);
    return dual;
  }
  const directOpen = (e: PostgresEngine): boolean => (e.connectionManager as unknown as { _directPool: unknown })._directPool != null;

  // The lane owner's ruling readiness-10635:1503-PST (fallback): until the driver proves each socket, the direct pool adds
  // no pid of its own, so a dual-pool brain refuses the seal while its direct pool has a recent or recorded connection.
  test('a dual-pool close whose heartbeat renewed on the direct lane moments ago refuses the seal: the direct pool adds no own pid (other_writer_live)', async () => {
    const dual = await useDualPool();
    const errors: unknown[] = [];
    const heartbeat = startConsumerHeartbeat(dual, randomUUID(), { kind: 'serve', mode: 'full', report: () => ({ restart_required: false, root_barrier_age_ms: null }), everyMs: 60_000, onError: (e) => errors.push(e) });
    try {
      await heartbeat.renew();
      expect(errors).toEqual([]);
      expect(directOpen(dual)).toBe(true); // the renewal ran on the direct pool, and its connection is still open
      const [{ n }] = await dual.executeRawDirect<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle' AND state_change > clock_timestamp() - interval '61 seconds'`);
      expect(n).toBeGreaterThan(0);
      expect(await markNow(deps())).toEqual({ refused: 'other_writer_live' }); // the renewal wrote, and its connection is still open
    } finally { await heartbeat.stop(); await dual.disconnect(); }
  }, 60_000);

  test('a dual-pool close refuses the seal while its own direct connection was active moments ago: the direct pool adds no own pid (other_backend_recent)', async () => {
    const dual = await useDualPool();
    try {
      await dual.executeRawDirect('SELECT 1');
      expect(await markNow(deps())).toEqual({ refused: 'other_backend_recent' }); // its own direct connection, used moments ago
    } finally { await dual.disconnect(); }
  }, 60_000);

  test('the seal never opens a dual-pool brain\'s direct pool to prove its connections', async () => {
    const dual = await useDualPool();
    try {
      expect(directOpen(dual)).toBe(false);
      expect(await markNow(deps())).toHaveProperty('token');
      expect(directOpen(dual)).toBe(false);
    } finally { await dual.disconnect(); }
  }, 60_000);

  test('a statistics reset is refused', async () => {
    const token = await sealed();
    await engine.executeRaw('SELECT pg_stat_reset()');
    expect(await quietSince(deps(), token)).toEqual({ ok: false, reason: 'stats_reset_changed' });
  }, 60_000);

  // Hole 4 (pinned, no code change): a write hidden by resetting only that table's counters still changes the
  // database's statistics epoch, so the check and the seal both refuse it before comparing counters.
  test('a write hidden by resetting one copied table\'s counters is refused at the check and at the seal (stats_reset_changed)', async () => {
    const basis = await readBasisNow(deps());
    expect(typeof basis).toBe('string');
    const sql = connection('psql-reset-one-table');
    await sql`INSERT INTO config (key, value) VALUES ('hidden-by-reset', '1')`;
    await finish(sql, 'psql-reset-one-table');
    await engine.executeRaw(`SELECT pg_stat_reset_single_table_counters('config'::regclass)`); // as superuser
    expect(await quietSince(deps(), basis)).toEqual({ ok: false, reason: 'stats_reset_changed' });
    expect(await sealMark(deps(), basis)).toEqual({ refused: 'stats_reset_changed' });
  }, 60_000);

  test('a TRUNCATE of a copied relation is refused', async () => {
    const token = await sealed();
    await engine.executeRaw('TRUNCATE config');
    expect(await quietSince(deps(), token)).toEqual({ ok: false, reason: 'relfilenode_changed' });
  }, 60_000);

  test('a copied relation dropped and created again is refused', async () => {
    const token = await sealed();
    await engine.executeRaw('DROP TABLE seal_probe_rel');
    await engine.executeRaw('CREATE TABLE seal_probe_rel (id int PRIMARY KEY)');
    await installWriterHooks(engine, dir);
    expect(await quietSince(deps(), token)).toEqual({ ok: false, reason: 'relation_oid_changed' });
  }, 60_000);

  test('track_counts off for the database is refused by a reader that was connected before and by a new one, at the seal and at the check', async () => {
    const token = await sealed();
    const name = await databaseName();
    await engine.executeRaw(`ALTER DATABASE "${name}" SET track_counts = off`);
    expect(await quietSince(deps(), token)).toEqual({ ok: false, reason: 'track_counts_off' });
    // The seal against a basis read while the counters were kept; no basis can be read once they are not.
    expect(await sealMark(deps(), token)).toEqual({ refused: 'track_counts_off' });
    expect(await readBasisNow(deps())).toBeNull();
    const fresh = openReadSource(engine);
    sources.push(fresh);
    expect(await quietSince(deps(fresh), token)).toEqual({ ok: false, reason: 'track_counts_off' });
    expect(await sealMark(deps(fresh), token)).toEqual({ refused: 'track_counts_off' });
    expect(await readBasisNow(deps(fresh))).toBeNull();
  }, 60_000);

  test('track_counts off for a role in this database is refused', async () => {
    const token = await sealed();
    const r = await throwawayRole([]);
    try {
      const name = await databaseName();
      await engine.executeRaw(`ALTER ROLE ${r.role} IN DATABASE "${name}" SET track_counts = off`);
      expect(await quietSince(deps(), token)).toEqual({ ok: false, reason: 'track_counts_off' });
      expect(await sealMark(deps(), token)).toEqual({ refused: 'track_counts_off' });
      expect(await readBasisNow(deps())).toBeNull();
    } finally { await r.drop(); }
  }, 60_000);
});

const p = hasDatabase() && preparedUrl ? describe : describe.skip;
p('the seal change token with prepared transactions (GBRAIN_TEST_PREPARED_DATABASE_URL, max_prepared_transactions > 0)', () => {
  let prepared: Template;
  beforeAll(async () => { assertSafeE2eDatabaseUrl(preparedUrl); prepared = await persistencePostgresTemplate(preparedUrl); }, 120_000);
  afterAll(async () => { await prepared.dispose(); });
  beforeEach(async () => { ({ engine, close } = await prepared.clone()); await prepare(); }, 60_000);
  afterEach(teardown, 60_000);

  test('a prepared transaction that holds a write is refused at the check and at the seal', async () => {
    const token = await sealed();
    const app = 'psql-writer-prepare';
    const w = connection(app);
    await w.unsafe(`BEGIN; INSERT INTO config (key, value) VALUES ('prep', '1') ON CONFLICT (key) DO NOTHING; PREPARE TRANSACTION 'seal_token_probe'`);
    await finish(w, app);
    try {
      expect(await quietSince(deps(), token)).toEqual({ ok: false, reason: 'prepared_transaction' });
      expect(await markNow(deps())).toEqual({ refused: 'prepared_transaction' });
    } finally { await engine.executeRaw(`ROLLBACK PREPARED 'seal_token_probe'`).catch(() => undefined); }
  }, 60_000);
});

/**
 * A dual-pool brain whose direct connections are not proven the primary's own (seal.ts `poolPids`): its direct URL
 * reaches another PostgreSQL server, or a proxy that sends the driver a backend pid that is not the server's. A
 * backend pid is a number only its own server can vouch for, so a foreign connection on the primary that carries the
 * sealing process's name and happens to share a pid with a direct connection must still be refused.
 *
 * The two-server cases need GBRAIN_TEST_SECOND_SERVER_URL: a superuser URL to a throwaway `test` database on a second
 * server (it advances that server's pids with COPY FROM PROGRAM until its next backend gets the foreign pid on the
 * primary); they are listed as skipped without it. The proxy case needs only DATABASE_URL: an in-process TCP proxy
 * rewrites the pid in BackendKeyData to the foreign connection's pid, as a pooler that hands out its own pids could.
 */
const secondUrl = process.env.GBRAIN_TEST_SECOND_SERVER_URL ?? '';
const x = hasDatabase() ? describe : describe.skip;
x('the seal on a dual-pool brain whose direct connections are not proven its own', () => {
  beforeAll(async () => { assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!); template = await persistencePostgresTemplate(process.env.DATABASE_URL!); }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); await prepare(); }, 60_000);
  afterEach(teardown, 60_000);

  /**
   * The clone reopened as a dual-pool engine whose direct connections (`size`, default one) go to `directUrl(cloneUrl)`,
   * its primary to `primary` (default the clone's own URL); the direct pool is not opened yet.
   */
  async function dualTo(was: string, db: string, directUrl: (cloneUrl: string) => string, o: { size?: number; primary?: string } = {}): Promise<PostgresEngine> {
    for (const r of sources.splice(0)) await r.close();
    await engine.disconnect(); // the clone's engine (or the previous attempt's) goes away; teardown still drops the database
    const admin = postgres(was, { max: 1, onnotice: () => undefined });
    try {
      for (let i = 0; i < 100 && (await admin`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = ${db} AND pid <> pg_backend_pid()`)[0]!.n > 0; i++) await new Promise((r) => setTimeout(r, 100));
    } finally { await admin.end({ timeout: 5 }); }
    const saved = { url: process.env.GBRAIN_DIRECT_DATABASE_URL, size: process.env.GBRAIN_DIRECT_POOL_SIZE };
    process.env.GBRAIN_DIRECT_DATABASE_URL = directUrl(was);
    process.env.GBRAIN_DIRECT_POOL_SIZE = String(o.size ?? 1);
    const dual = new PostgresEngine();
    try { await dual.connect({ database_url: o.primary ?? was, poolSize: 2 }); } finally {
      if (saved.url === undefined) delete process.env.GBRAIN_DIRECT_DATABASE_URL; else process.env.GBRAIN_DIRECT_DATABASE_URL = saved.url;
      if (saved.size === undefined) delete process.env.GBRAIN_DIRECT_POOL_SIZE; else process.env.GBRAIN_DIRECT_POOL_SIZE = saved.size;
    }
    expect(dual.connectionManager?.isDualPoolActive()).toBe(true);
    engine = dual;
    reads = openReadSource(dual);
    sources.push(reads);
    return dual;
  }
  const directPids = (e: PostgresEngine): unknown => (e.connectionManager?.peekDirectPool() as unknown as { backend_pids?: unknown } | null)?.backend_pids;

  /**
   * A Postgres-protocol proxy in front of the direct URL. Per accepted connection `i` (1-based): `to(i)` is the server it
   * forwards to (default the clone's), `keyPid(i)` a pid written into the BackendKeyData the driver records (null: passed
   * through), `status(i)` a status byte written into its next ReadyForQuery (null: passed through), `hold(i, chunk)` a delay
   * in ms before a client chunk is forwarded. A TLS session (SSLRequest answered 'S') is passed through untouched, so the
   * rewrites need a plaintext URL (`plaintext` below).
   */
  async function pgProxy(o: { to?: (i: number) => URL; keyPid?: (i: number) => number | null; status?: (i: number) => number | null; hold?: (i: number, chunk: Buffer) => number }): Promise<{ port: number; via: (was: string, role?: { role: string }) => string; close: () => Promise<void> }> {
    const accepted: Socket[] = [];
    let n = 0;
    const server = createServer((client) => {
      const i = ++n;
      const target = o.to?.(i) ?? new URL(url());
      const up = netConnect({ host: target.hostname, port: Number(target.port || 5432) });
      accepted.push(client, up);
      let queue = Promise.resolve();
      let sslAsked = false;
      let first = true;
      let through = false;
      let buf = Buffer.alloc(0);
      client.on('data', (c: Buffer) => {
        if (first && c.length === 8 && c.readInt32BE(4) === 80877103) sslAsked = true; // SSLRequest: one byte comes back
        first = false;
        queue = queue.then(async () => { const ms = o.hold?.(i, c) ?? 0; if (ms > 0) await new Promise((r) => setTimeout(r, ms)); up.write(c); });
      });
      up.on('data', (c: Buffer) => {
        if (through) { client.write(c); return; }
        if (sslAsked) {
          sslAsked = false;
          client.write(c.subarray(0, 1));
          if (c[0] === 0x53) { through = true; if (c.length > 1) client.write(c.subarray(1)); return; } // 'S': a TLS stream from here on
          c = c.subarray(1);
        }
        buf = Buffer.concat([buf, c]);
        let at = 0;
        while (buf.length - at >= 5) {
          const len = buf.readInt32BE(at + 1);
          if (buf.length - at < 1 + len) break;
          if (buf[at] === 0x4b) { const pid = o.keyPid?.(i) ?? null; if (pid !== null) buf.writeInt32BE(pid, at + 5); } // BackendKeyData: the pid the driver records
          if (buf[at] === 0x5a) { const st = o.status?.(i) ?? null; if (st !== null) buf[at + 5] = st; } // ReadyForQuery
          at += 1 + len;
        }
        if (at > 0) { client.write(buf.subarray(0, at)); buf = buf.subarray(at); }
      });
      client.on('close', () => up.destroy());
      up.on('close', () => client.destroy());
      client.on('error', () => undefined);
      up.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return {
      port,
      /** `was` (the clone's URL) through this proxy, as `role` (a throwawayRole) when given. */
      via: (was, role) => {
        const u = new URL(was);
        u.hostname = '127.0.0.1';
        u.port = String(port);
        if (role) { u.username = role.role; Object.assign(u, { password: ['gbtest', role.role].join('_') }); }
        return u.toString();
      },
      close: async () => { for (const sk of accepted) sk.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); },
    };
  }
  /** The proxy can read and rewrite the startup only on a plaintext URL; with sslmode set those tests are skipped, saying so. */
  const plaintext = !/[?&]sslmode=/.test(process.env.DATABASE_URL ?? '');
  const rewriting = plaintext ? test : test.skip;
  const tlsSkip = plaintext ? '' : ' [skipped: DATABASE_URL sets sslmode, so the proxy cannot read or rewrite the encrypted startup]';

  /** The sealing process's own name, read the way the seal reads it (a quiet seal now, before anything else connects). */
  async function sealingName(): Promise<{ app: string; basis: string }> {
    const basis = await readBasisNow(deps());
    expect(typeof basis).toBe('string');
    return { app: (JSON.parse(basis!) as { app: string }).app, basis: basis! };
  }

  /** A foreign client on the primary under `app`, connected and idle: its pid, and a way to open a write it holds. */
  async function foreign(app: string): Promise<{ pid: number; hold: () => Promise<() => Promise<void>> }> {
    const sql = connection(app);
    const [{ pid }] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    return {
      pid,
      hold: async () => {
        let release!: () => void;
        const held = new Promise<void>((r) => { release = r; });
        let started!: () => void;
        const open = new Promise<void>((r) => { started = r; });
        const tx = sql.begin(async (t) => { await t`INSERT INTO config (key, value) VALUES ('seal-foreign-open', '1') ON CONFLICT (key) DO NOTHING`; started(); await held; }).catch(() => undefined);
        await open;
        return async () => { release(); await tx; };
      },
    };
  }

  /** On the second server, forks until its last pid is `pid - 1`, so its next backend gets `pid`. Returns the last pid reached. */
  async function advanceSecondTo(admin: ReturnType<typeof postgres>, pid: number): Promise<number> {
    await admin.unsafe('CREATE TEMP TABLE IF NOT EXISTS seal_pid_advance (x text)');
    await admin.unsafe('TRUNCATE seal_pid_advance');
    await admin.unsafe(`COPY seal_pid_advance FROM PROGRAM 'T=${pid - 1}; L=0; while [ "$L" -lt "$T" ]; do : & L=$!; wait; done; echo $L'`);
    const [row] = await admin.unsafe<{ x: string }[]>('SELECT x FROM seal_pid_advance');
    return Number(row?.x);
  }

  const two = secondUrl ? test : test.skip;
  for (const collide of [true, false]) {
    two(`a direct pool on another server ${collide ? 'whose connection has the pid' : 'whose connection does not have the pid'} of a foreign writer on the primary under the sealing process's name: the seal is refused (other_writer_open)`, async () => {
      assertSafeE2eDatabaseUrl(secondUrl);
      const admin = postgres(secondUrl, { max: 1, onnotice: () => undefined });
      const was = url();
      const db = await databaseName();
      try {
        for (let attempt = 0; ; attempt++) {
          const dual = await dualTo(was, db, () => secondUrl);
          try {
            const { app, basis } = await sealingName();
            const f = await foreign(app);
            if (collide) {
              const [{ last }] = await admin<{ last: number }[]>`SELECT pg_backend_pid() AS last`;
              if (last >= f.pid - 1) throw new Error(`the second server's pids (${last}) are already past the foreign pid ${f.pid}: use a fresh second server`);
              await advanceSecondTo(admin, f.pid);
            }
            await dual.executeRawDirect('SELECT 1'); // the direct pool opens on the second server
            const pids = directPids(dual);
            expect(Array.isArray(pids)).toBe(true);
            if (collide && !(pids as number[]).includes(f.pid)) {
              if (attempt < 3) continue; // another process on the second server took the pid first
              throw new Error(`no pid collision after ${attempt + 1} attempts (direct ${JSON.stringify(pids)}, foreign ${f.pid})`);
            }
            if (!collide) expect(pids).not.toContain(f.pid);
            const release = await f.hold();
            try {
              expect(await sealMark(deps(), basis)).toEqual({ refused: 'other_writer_open' });
            } finally { await release(); }
            return;
          } finally {
            for (const s of sockets.splice(0)) await s.end({ timeout: 5 }).catch(() => undefined);
            await dual.disconnect();
          }
        }
      } finally { await admin.end({ timeout: 5 }); }
    }, 180_000);
  }

  test('the direct pool\'s open probe records its backend pid, the pid the driver held and the server it reached; nothing before the pool opens or after it closes', async () => {
    const dual = await dualTo(url(), await databaseName(), (was) => was);
    try {
      expect(dual.connectionManager!.peekDirectProbe()).toBeNull();
      await dual.executeRawDirect('SELECT 1');
      const probe = dual.connectionManager!.peekDirectProbe()!;
      const [server] = await dual.executeRaw<{ pid: number; sysid: string; started: string; db: string }>(`SELECT (SELECT system_identifier FROM pg_catalog.pg_control_system())::text AS sysid, extract(epoch FROM pg_catalog.pg_postmaster_start_time())::text AS started, current_database()::text AS db`);
      expect(probe).toEqual({ pid: expect.any(Number), driverPids: [probe.pid], database: server!.db, systemIdentifier: server!.sysid, postmasterStart: server!.started });
      expect(directPids(dual)).toEqual([probe.pid]);
    } finally { await dual.disconnect(); }
    expect(dual.connectionManager?.peekDirectProbe() ?? null).toBeNull();
  }, 60_000);

  test('a direct login that may not read the server identity still opens the direct pool, which is left unproven', async () => {
    await engine.executeRaw('REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC'); // this database only
    const r = await throwawayRole([]);
    const dual = await dualTo(url(), await databaseName(), (was) => {
      const u = new URL(was);
      u.username = r.role;
      Object.assign(u, { password: ['gbtest', r.role].join('_') });
      return u.toString();
    });
    try {
      const [{ pid }] = await dual.executeRawDirect<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect(dual.connectionManager!.peekDirectProbe()).toEqual({ pid, driverPids: [pid], database: expect.any(String), systemIdentifier: null, postmasterStart: null });
      expect(await markNow(deps())).toHaveProperty('token'); // the primary's own read is not affected
    } finally {
      await r.drop();
      await dual.disconnect();
    }
  }, 60_000);

  rewriting(`a direct URL through a proxy that sends the driver another backend pid gets no exemption: a foreign writer with that pid under the sealing process's name is refused (other_writer_open)${tlsSkip}`, async () => {
    const r = await throwawayRole([]); // a direct login that cannot write a copied relation, so its own backend is never waited on
    let pid = 0;
    const proxy = await pgProxy({ keyPid: () => pid });
    const dual = await dualTo(url(), await databaseName(), (was) => proxy.via(was, r));
    try {
      const { app, basis } = await sealingName();
      const f = await foreign(app);
      pid = f.pid;
      await dual.executeRawDirect('SELECT 1'); // the direct pool opens through the proxy
      expect(directPids(dual)).toEqual([f.pid]); // the driver holds the pid the proxy sent, not its server's
      const release = await f.hold();
      try {
        expect(await sealMark(deps(), basis)).toEqual({ refused: 'other_writer_open' });
      } finally { await release(); }
    } finally {
      for (const s of sockets.splice(0)) await s.end({ timeout: 5 }).catch(() => undefined);
      await r.drop(); // through the dual engine's primary pool, before it closes
      await dual.disconnect();
      await proxy.close();
    }
  }, 120_000);

  rewriting(`a proxy that passes the probe's connection through and sends a second direct connection a foreign writer's pid: only the probed pid is trusted, so the foreign writer is refused at the seal (other_writer_open) and at the check${tlsSkip}`, async () => {
    const r = await throwawayRole([]);
    let pid: number | null = null;
    const proxy = await pgProxy({ keyPid: (i) => (i >= 2 ? pid : null) });
    const dual = await dualTo(url(), await databaseName(), (was) => proxy.via(was, r), { size: 2 });
    try {
      const { app, basis } = await sealingName();
      const sql = connection(app);
      const [{ pid: fpid }] = await sql<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      pid = fpid;
      await dual.executeRawDirect('SELECT 1'); // the probe's connection, passed through
      expect(dual.connectionManager!.peekDirectProbe()).not.toBeNull();
      await Promise.all([1, 2].map(() => dual.executeRawDirect('SELECT pg_sleep(0.4)'))); // a second direct connection
      expect(directPids(dual)).toContain(fpid);
      let release!: () => void;
      const held = new Promise<void>((res) => { release = res; });
      let started!: () => void;
      const open = new Promise<void>((res) => { started = res; });
      const tx = sql.begin(async (t) => { await t`INSERT INTO config (key, value) VALUES ('seal-two-direct-open', '1')`; started(); await held; });
      await open;
      let mark: unknown;
      try { mark = await sealMark(deps(), basis); } finally { release(); await tx; }
      for (let i = 0; i < 30 && !((await quietSince(deps(), basis)) as { reason?: string }).reason?.startsWith('writes'); i++) await new Promise((res) => setTimeout(res, 1000));
      const basis2 = (await readBasisNow(deps()))!;
      await sql`SELECT count(*) FROM seal_probe_rel`; // its statistics flush at idle; the write right after stays pending a while
      await sql`INSERT INTO config (key, value) VALUES ('seal-two-direct-committed', '1')`;
      const { calls, rpc } = fakeRpc(basis2);
      await confirmSeal({ ...deps(), rpc, revokeRetryMs: [] });
      // both verdicts at once, so a failure shows each: the seal and the check
      expect({ mark, check: calls.map((c) => (c.method === 'confirmSeal' ? `confirmSeal ok=${c.args.ok}` : c.method)) }).toEqual({ mark: { refused: 'other_writer_open' }, check: ['state', 'confirmSeal ok=false'] });
    } finally {
      for (const s of sockets.splice(0)) await s.end({ timeout: 5 }).catch(() => undefined);
      await r.drop();
      await dual.disconnect();
      await proxy.close();
    }
  }, 120_000);

  rewriting(`a probed direct connection that closes is not trusted again, even when a new connection comes back with the same pid${tlsSkip}`, async () => {
    const r = await throwawayRole([]);
    let pid: number | null = null;
    const proxy = await pgProxy({ keyPid: (i) => (i >= 2 ? pid : null) });
    const dual = await dualTo(url(), await databaseName(), (was) => proxy.via(was, r));
    try {
      await dual.executeRawDirect('SELECT 1');
      const probe = dual.connectionManager!.peekDirectProbe()!;
      expect(directPids(dual)).toEqual([probe.pid]);
      pid = probe.pid;
      await engine.executeRaw('SELECT pg_terminate_backend($1)', [probe.pid]);
      for (let i = 0; i < 100 && (directPids(dual) as number[]).includes(probe.pid); i++) await new Promise((res) => setTimeout(res, 50));
      expect(directPids(dual)).toEqual([]);
      await dual.executeRawDirect('SELECT 1').catch(() => dual.executeRawDirect('SELECT 1')); // a new connection; the proxy sends it the probed pid
      expect(directPids(dual)).toEqual([probe.pid]);
      expect(dual.connectionManager!.peekDirectProbe()).toBeNull();
    } finally {
      await r.drop();
      await dual.disconnect();
      await proxy.close();
    }
  }, 120_000);

  const twoPlain = secondUrl && plaintext ? test : test.skip;
  twoPlain(`a proxy whose probe connection goes to another server and is retired before the identity read, which then reaches the primary: the direct pool is not proven, and a foreign writer whose pid a later direct connection holds is refused (other_writer_open)${tlsSkip}${secondUrl ? '' : ' [skipped: needs GBRAIN_TEST_SECOND_SERVER_URL]'}`, async () => {
    assertSafeE2eDatabaseUrl(secondUrl);
    const admin = postgres(secondUrl, { max: 1, onnotice: () => undefined });
    const db = await databaseName();
    await admin.unsafe(`CREATE DATABASE "${db}"`); // the same database name on the other server
    let armed = false;
    const other = new URL(secondUrl);
    const proxy = await pgProxy({
      to: (i) => (i === 2 ? new URL(url()) : other),
      hold: (i, c) => { if (i === 1 && c.toString('latin1').includes('pg_backend_pid()')) armed = true; return 0; },
      status: (i) => (i === 1 && armed ? (armed = false, 0x54) : null), // 'T': the driver retires the probe's first connection
    });
    const dual = await dualTo(url(), db, (was) => proxy.via(was), { size: 3 });
    try {
      const { app, basis } = await sealingName();
      const f = await foreign(app);
      await dual.executeRawDirect('SELECT 1').catch(() => undefined);
      const [{ last }] = await admin<{ last: number }[]>`SELECT pg_backend_pid() AS last`;
      if (last >= f.pid - 1) throw new Error(`the second server's pids (${last}) are already past the foreign pid ${f.pid}: use a fresh second server`);
      await advanceSecondTo(admin, f.pid);
      await Promise.all([1, 2].map(() => dual.executeRawDirect('SELECT pg_sleep(0.3)').catch(() => undefined))); // a direct connection to the other server
      expect(directPids(dual)).toContain(f.pid);
      const release = await f.hold();
      try {
        expect(await sealMark(deps(), basis)).toEqual({ refused: 'other_writer_open' });
      } finally { await release(); }
    } finally {
      for (const s of sockets.splice(0)) await s.end({ timeout: 5 }).catch(() => undefined);
      await dual.disconnect();
      await proxy.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`).catch(() => undefined);
      await admin.end({ timeout: 5 });
    }
  }, 180_000);

  test('a direct-pool open that finishes after the manager was closed and reopened does not hide the new pool\'s probe; the seal still does not trust it (other_backend_recent)', async () => {
    let holding = false;
    const proxy = await pgProxy({ hold: (i) => (i === 1 && !holding ? (holding = true, 3000) : 0) }); // holds the first open's startup 3 s
    const dual = await dualTo(url(), await databaseName(), (was) => proxy.via(was));
    try {
      const cm = dual.connectionManager!;
      const first = dual.executeRawDirect('SELECT 1').then(() => 'opened', (e: { code?: string }) => e.code ?? 'failed');
      for (let i = 0; i < 100 && !holding; i++) await new Promise((res) => setTimeout(res, 20));
      await cm.disconnect();
      await dual.executeRawDirect('SELECT 1'); // the second open is adopted first
      expect(await first).toBe('CONNECTION_ENDED');
      expect(cm.peekDirectProbe()).not.toBeNull();
      await dual.executeRawDirect('SELECT 1');
      expect(await markNow(deps())).toEqual({ refused: 'other_backend_recent' }); // the direct pool adds no own pid, proven or not
    } finally {
      await dual.disconnect();
      await proxy.close();
    }
  }, 120_000);

  test('a writer login that may not run pg_control_system() never proves its direct pool, so a quiet brain with both pools refuses the seal (other_backend_recent)', async () => {
    const r = await throwawayRole(['GRANT ALL ON ALL TABLES IN SCHEMA public TO $ROLE', 'GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO $ROLE', 'GRANT USAGE, CREATE ON SCHEMA public TO $ROLE'], true);
    await engine.executeRaw('REVOKE EXECUTE ON FUNCTION pg_catalog.pg_control_system() FROM PUBLIC'); // this database only
    const ownerUrl = url();
    const u = new URL(ownerUrl);
    u.username = r.role;
    Object.assign(u, { password: ['gbtest', r.role].join('_') });
    const as = u.toString();
    const dual = await dualTo(ownerUrl, await databaseName(), () => as, { primary: as });
    try {
      await dual.executeRawDirect('SELECT 1');
      expect(dual.connectionManager!.peekDirectProbe()).toMatchObject({ systemIdentifier: null });
      await dual.executeRaw(`INSERT INTO config (key, value) VALUES ('seal-no-sysid', '1')`); // the login writes
      await dual.executeRawDirect('SELECT 1'); // a heartbeat-like direct statement
      expect(await markNow(deps())).toEqual({ refused: 'other_backend_recent' });
    } finally {
      await dual.disconnect();
      const admin = postgres(ownerUrl, { max: 1, onnotice: () => undefined }); // the role's own engine cannot drop it
      try { await admin.unsafe(`DROP OWNED BY ${r.role}`).catch(() => undefined); await admin.unsafe(`DROP ROLE IF EXISTS ${r.role}`).catch(() => undefined); } finally { await admin.end({ timeout: 5 }); }
    }
  }, 120_000);
  rewriting(`a second direct connection that reports the probed connection's pid does not keep the probe once the probed connection closes${tlsSkip}`, async () => {
    let pid: number | null = null;
    const proxy = await pgProxy({ keyPid: (i) => (i >= 2 ? pid : null) });
    const dual = await dualTo(url(), await databaseName(), (was) => proxy.via(was), { size: 2 });
    try {
      await dual.executeRawDirect('SELECT 1'); // the probe's connection, passed through
      const probe = dual.connectionManager!.peekDirectProbe()!;
      expect(probe.driverPids).toEqual([probe.pid]);
      pid = probe.pid;
      await Promise.all([1, 2].map(() => dual.executeRawDirect('SELECT pg_sleep(0.4)'))); // a second direct connection; the proxy sends it the probed pid
      expect(directPids(dual)).toEqual([probe.pid, probe.pid]);
      await engine.executeRaw('SELECT pg_terminate_backend($1)', [probe.pid]);
      for (let i = 0; i < 100 && (directPids(dual) as number[]).length > 1; i++) await new Promise((res) => setTimeout(res, 50));
      expect(directPids(dual)).toEqual([probe.pid]); // the second connection still reports the closed one's pid
      expect(dual.connectionManager!.peekDirectProbe()).toBeNull();
    } finally {
      await dual.disconnect();
      await proxy.close();
    }
  }, 120_000);

  test('a probed direct connection under the sealing process\'s name refuses the seal, whether one or two direct connections report its pid (other_backend_recent)', async () => {
    const { app, basis } = await sealingName();
    const own = connection(app); // stands in for the probed direct connection: a writer login under the sealing process's name
    const [{ pid }] = await own<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
    const [server] = await engine.executeRaw<{ sysid: string; started: string; db: string }>(`SELECT (SELECT system_identifier FROM pg_catalog.pg_control_system())::text AS sysid, extract(epoch FROM pg_catalog.pg_postmaster_start_time())::text AS started, current_database()::text AS db`);
    // The engine's own pool, and a direct pool whose driver reports `pids` and whose probe proved `pid` on this server.
    const primary = (pids: number[]) => ({
      sql: engine.sql,
      connectionManager: { peekDirectPool: () => ({ backend_pids: pids }), peekDirectProbe: () => ({ pid, driverPids: [pid], database: server!.db, systemIdentifier: server!.sysid, postmasterStart: server!.started }) },
    }) as unknown as PostgresEngine;
    expect(await sealMark({ ...deps(), primary: primary([pid]) }, basis)).toEqual({ refused: 'other_backend_recent' }); // a proven probe adds no own pid
    expect(await sealMark({ ...deps(), primary: primary([pid, pid]) }, basis)).toEqual({ refused: 'other_backend_recent' });
  }, 60_000);

  test('a direct login that may not run has_function_privilege() still opens the direct pool, left unproven: its recent direct connection refuses the seal (other_backend_recent)', async () => {
    const r = await throwawayRole(['GRANT ALL ON ALL TABLES IN SCHEMA public TO $ROLE', 'GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO $ROLE', 'GRANT USAGE, CREATE ON SCHEMA public TO $ROLE'], true);
    await engine.executeRaw('REVOKE EXECUTE ON FUNCTION pg_catalog.has_function_privilege(text, text) FROM PUBLIC'); // this database only
    const ownerUrl = url();
    const dual = await dualTo(ownerUrl, await databaseName(), (was) => {
      const u = new URL(was);
      u.username = r.role;
      Object.assign(u, { password: ['gbtest', r.role].join('_') });
      return u.toString();
    });
    try {
      const [{ pid }] = await dual.executeRawDirect<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      expect(dual.connectionManager!.peekDirectProbe()).toEqual({ pid, driverPids: [pid], database: expect.any(String), systemIdentifier: null, postmasterStart: null });
      expect(await markNow(deps())).toEqual({ refused: 'other_backend_recent' });
    } finally {
      await dual.disconnect();
      const admin = postgres(ownerUrl, { max: 1, onnotice: () => undefined });
      try { await admin.unsafe(`DROP OWNED BY ${r.role}`).catch(() => undefined); await admin.unsafe(`DROP ROLE IF EXISTS ${r.role}`).catch(() => undefined); } finally { await admin.end({ timeout: 5 }); }
    }
  }, 120_000);

  for (const fn of ['pg_backend_pid()', 'current_database()']) {
    test(`a direct login that may not run ${fn} still opens the direct pool, with no probe recorded: its recent direct connection refuses the seal (other_backend_recent)`, async () => {
      const r = await throwawayRole(['GRANT ALL ON ALL TABLES IN SCHEMA public TO $ROLE', 'GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO $ROLE', 'GRANT USAGE, CREATE ON SCHEMA public TO $ROLE'], true);
      const ownerUrl = url();
      const dual = await dualTo(ownerUrl, await databaseName(), (was) => {
        const u = new URL(was);
        u.username = r.role;
        Object.assign(u, { password: ['gbtest', r.role].join('_') });
        return u.toString();
      });
      await engine.executeRaw(`REVOKE EXECUTE ON FUNCTION pg_catalog.${fn.replace('()', '')}() FROM PUBLIC`); // this database only
      try {
        expect(await dual.executeRawDirect<{ one: number }>('SELECT 1 AS one')).toEqual([{ one: 1 }]); // the direct statement runs
        expect(dual.connectionManager!.peekDirectProbe()).toBeNull();
        expect(Array.isArray(directPids(dual)) && (directPids(dual) as number[]).length).toBe(1);
        await expect(dual.executeRawDirect(`SELECT ${fn}`)).rejects.toThrow(/permission denied/); // the revoke holds for this login
        await dual.executeRawDirect('SELECT 1');
        expect(await markNow(deps())).toEqual({ refused: 'other_backend_recent' });
      } finally {
        await dual.disconnect();
        const admin = postgres(ownerUrl, { max: 1, onnotice: () => undefined });
        try { await admin.unsafe(`GRANT EXECUTE ON FUNCTION pg_catalog.${fn.replace('()', '')}() TO PUBLIC`).catch(() => undefined); await admin.unsafe(`DROP OWNED BY ${r.role}`).catch(() => undefined); await admin.unsafe(`DROP ROLE IF EXISTS ${r.role}`).catch(() => undefined); } finally { await admin.end({ timeout: 5 }); }
      }
    }, 120_000);
  }

  /**
   * A gateway in front of the direct URL that refuses its first login with a startup FATAL 42501 (`refuseFirst`) and
   * forwards every later one, or forwards every login but drops the connection when the client sends a message that holds
   * `dropOn`. Plaintext only (`rewriting`): it reads the client's messages.
   */
  async function directGateway(o: { refuseFirst?: boolean; dropOn?: string }): Promise<{ via: (was: string) => string; logins: () => number; dropped: () => number; close: () => Promise<void> }> {
    const target = new URL(url());
    const open: Socket[] = [];
    let logins = 0, dropped = 0;
    const server = createServer((client) => {
      const i = ++logins;
      open.push(client);
      client.on('error', () => undefined);
      if (o.refuseFirst && i === 1) {
        client.once('data', () => { // the startup message: answer it as a server refusing the login
          const body = Buffer.from('SFATAL\0VFATAL\0C42501\0Mpermission denied for database\0\0');
          const length = Buffer.alloc(4);
          length.writeUInt32BE(body.length + 4);
          client.end(Buffer.concat([Buffer.from('E'), length, body]));
        });
        return;
      }
      const up = netConnect({ host: target.hostname, port: Number(target.port || 5432) });
      open.push(up);
      up.on('error', () => undefined);
      client.on('data', (c: Buffer) => {
        if (o.dropOn && c.includes(o.dropOn)) { dropped++; client.destroy(); up.destroy(); return; }
        up.write(c);
      });
      up.on('data', (c: Buffer) => client.write(c));
      client.on('close', () => up.destroy());
      up.on('close', () => client.destroy());
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    return {
      via: (was) => { const u = new URL(was); u.hostname = '127.0.0.1'; u.port = String(port); return u.toString(); },
      logins: () => logins,
      dropped: () => dropped,
      close: async () => { for (const sk of open) sk.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); },
    };
  }

  rewriting(`a direct login the server refuses at startup with 42501 fails the open, even when a second login would get through${tlsSkip}`, async () => {
    const gateway = await directGateway({ refuseFirst: true });
    const dual = await dualTo(url(), await databaseName(), (was) => gateway.via(was));
    try {
      await expect(dual.executeRawDirect('SELECT 1')).rejects.toMatchObject({ code: '42501' });
      expect(gateway.logins()).toBe(1); // no second login hid the refusal
      expect(dual.connectionManager!.peekDirectProbe()).toBeNull();
    } finally {
      await dual.disconnect();
      await gateway.close();
    }
  }, 120_000);

  rewriting(`a direct connection lost during the open's identity read fails the open${tlsSkip}`, async () => {
    const gateway = await directGateway({ dropOn: 'system_identifier' });
    const dual = await dualTo(url(), await databaseName(), (was) => gateway.via(was));
    try {
      await expect(dual.executeRawDirect('SELECT 1')).rejects.toThrow();
      expect(gateway.dropped()).toBe(1); // the identity read was sent, and its connection was lost
      expect(dual.connectionManager!.peekDirectProbe()).toBeNull();
    } finally {
      await dual.disconnect();
      await gateway.close();
    }
  }, 120_000);

  rewriting(`a direct open where nothing is refused still opens through the same gateway and records its probe${tlsSkip}`, async () => {
    const gateway = await directGateway({});
    const dual = await dualTo(url(), await databaseName(), (was) => gateway.via(was));
    try {
      expect(await dual.executeRawDirect<{ one: number }>('SELECT 1 AS one')).toEqual([{ one: 1 }]);
      expect(gateway.logins()).toBe(1);
      expect(dual.connectionManager!.peekDirectProbe()).toMatchObject({ pid: expect.any(Number), systemIdentifier: expect.any(String) });
    } finally {
      await dual.disconnect();
      await gateway.close();
    }
  }, 120_000);
});
