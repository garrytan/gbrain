/**
 * The piece cap of the shadow seed (src/shadow/seed-pieces.ts) on a real Postgres primary, read directly and through a
 * transaction-mode pgbouncer, into the real Rust store.
 *
 * Protects (plan: "Piece cap"): with the store import slowed and the read delayed at setup, at the read and at COMMIT, the
 * seed's backend is never `idle in transaction` and no seed transaction is older than SEED_PIECE_MAX_MS; a lost client
 * releases its backend; a read past the deadline shrinks the piece and the seed still finishes with every row; a one-row
 * timeout stops with SEED_PIECE_TIMEOUT, keeps the checkpoint, and a rerun resumes; a COMMIT stalled on a stopped backend stops the seed
 * with `cancel_unconfirmed` (a COMMIT cannot be cancelled), and a rerun finishes once the backend is freed.
 * Regression it catches: a piece that holds a transaction open across the store import, a deadline that does not reach
 * the server, a shrink that gives up early, a seed that starts the next piece on a backend still in its last transaction.
 *
 * `piece()` hands `fn` a transaction whose `executeRaw` passes the deadline `{ signal }`, so the driver fences each statement and a
 * client-deadline cancel is confirmed (the shrink and `one_row` paths). COMMIT is never fenced: a stalled COMMIT stops with
 * `cancel_unconfirmed`, and the COMMIT case pins that.
 * Needs DATABASE_URL and the addon; the pgbouncer arm needs GBRAIN_PGBOUNCER_URL, a transaction-mode pgbouncer in
 * front of the same server (client: `postgresql://<user>@127.0.0.1:6543/postgres`, any database name is forwarded; its
 * ignore_startup_parameters must list statement_timeout and idle_in_transaction_session_timeout, as a managed pooler's does).
 * Also protects (moved from test/shadow-seed-pieces-owner-only.test.ts, which needs no Postgres): a row-level security
 * policy on the marks tightened between a piece's snapshot and its lock stops the seed with seed_marks_unreadable, and a
 * later run by a login that reads every mark copies them all.
 * In the evidence lane (GBRAIN_TEST_SEED_EVIDENCE=1 with GBRAIN_TEST_RUST_ADDON_REQUIRED=1) a missing prerequisite FAILS the case.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../../src/core/rust-engine/store.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import {
  runPieceSeed, SEED_CANCEL_CONFIRM_MS, SEED_PIECE_DEADLINE_MS, SEED_PIECE_MAX_MS, SEED_PIECE_SERVER_TIMEOUT_MS, SEED_RELEASE_POLL_SQL,
  SEED_XACT_START_SQL, SeedStop,
  type PieceEvent, type PieceFaults, type PieceSeedOptions, type PieceTarget,
} from '../../src/shadow/seed-pieces.ts';
import { seedProgressPath } from '../../src/shadow/seed-progress.ts';
import { readSeedRecord } from '../../src/shadow/seed.ts';
import { hasDatabase } from './helpers.ts';
import { isolatedPersistencePostgres, persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { evidenceSuite, evTest, evTestNeeds } from '../helpers/seed-evidence.ts';
import { backendHoldsTransaction as holdsTransaction, Sampler, sleep } from '../helpers/seed-pg-probe.ts';
import { fillSeedFixture } from '../helpers/shadow-seed-fixture.ts';
import { notePrerequisiteSkip } from '../helpers/prerequisite-skip.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON) notePrerequisiteSkip('GBRAIN_TEST_REQUIRE_RUST_ADDON', import.meta.path);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1')) {
  throw new Error(`the Rust addon is required here (GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_REQUIRE_RUST_ADDON is 1) but ${BUILT} does not exist; run bun run rust:build`);
}
const PGBOUNCER_URL = process.env.GBRAIN_PGBOUNCER_URL;
const DATA = new Set(['pages', 'links', 'tags', 'content_chunks']);
const PAGES = 40; // 42 pages with the fixture: with a 4 kB piece budget and 3-row import calls, a few dozen pieces

type Store = PieceTarget & { close(): Promise<void> };
type Arm = 'direct' | 'pgbouncer';

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let addon: RustAddon;
let engine: PostgresEngine;
let close: () => Promise<void>;
let database = '';
let bouncer: PostgresEngine | null = null;
let sampler: Sampler | null = null;
const dirs: string[] = [];
const toRelease: number[] = [];

const backendHoldsTransaction = (pid: number): Promise<boolean> => holdsTransaction(process.env.DATABASE_URL!, pid);

/**
 * True when this OS user runs the server, so a backend pid it reports is a local process this test may signal. The COMMIT
 * stall test sends SIGSTOP to one; a server in a container (the CI service) reports pids from its own namespace, where the
 * same number can name an unrelated host process, so there the test is skipped.
 */
async function canSignalBackends(url: string): Promise<boolean> {
  const sql = postgres(url, { max: 1, onnotice: () => undefined, prepare: false, connect_timeout: 10 });
  try {
    const [row] = await sql.unsafe<{ pid: number | string }[]>('SELECT pg_backend_pid() AS pid');
    const status = readFileSync(`/proc/${Number(row!.pid)}/status`, 'utf8');
    return /^Name:\s+postgres\s*$/m.test(status) && Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]) === process.getuid?.();
  } catch {
    return false; // no /proc entry (another namespace, or not Linux) or no server: not signalable from here
  } finally {
    await sql.end().catch(() => undefined);
  }
}
/**
 * The Docker container that runs the DATABASE_URL server, when it runs in one (CI sets it to the service container's id).
 * Its backend pids are pids in the container, so the test signals them with `docker exec`, never with process.kill on this host.
 */
const PG_CONTAINER = process.env.GBRAIN_TEST_SEED_PG_CONTAINER || '';

/** Sends `signal` to a backend: inside its container when PG_CONTAINER is set, else as a local process. */
function signalBackend(pid: number, signal: 'SIGSTOP' | 'SIGCONT'): void {
  if (!PG_CONTAINER) { process.kill(pid, signal); return; }
  // The pgvector image has no kill binary, so the signal goes through the shell's kill builtin.
  const r = spawnSync('docker', ['exec', PG_CONTAINER, 'sh', '-c', 'kill -s "$1" "$2"', 'sh', signal.slice(3), String(pid)], { encoding: 'utf8', timeout: 10_000 });
  if (r.status !== 0) throw new Error(`docker exec ${PG_CONTAINER} kill -s ${signal.slice(3)} ${pid} failed: ${r.error?.message ?? `${r.stdout}${r.stderr}`.trim()}`);
}

/** True when PG_CONTAINER names the DATABASE_URL server's container: the backend that answers is a postgres process in it. */
async function canSignalContainerBackends(url: string): Promise<boolean> {
  const sql = postgres(url, { max: 1, onnotice: () => undefined, prepare: false, connect_timeout: 10 });
  try {
    const [row] = await sql.unsafe<{ pid: number | string }[]>('SELECT pg_backend_pid() AS pid');
    const r = spawnSync('docker', ['exec', PG_CONTAINER, 'cat', `/proc/${Number(row!.pid)}/status`], { encoding: 'utf8', timeout: 10_000 });
    return r.status === 0 && /^Name:\s+postgres\s*$/m.test(r.stdout);
  } catch {
    return false;
  } finally {
    await sql.end().catch(() => undefined);
  }
}
const LOCAL_BACKENDS = !hasDatabase() ? false
  : PG_CONTAINER ? await canSignalContainerBackends(process.env.DATABASE_URL!)
  : await canSignalBackends(process.env.DATABASE_URL!);
const tempDir = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-seed-pieces-pg-')); dirs.push(d); return d; };

async function fillPages(db: BrainEngine, n = PAGES): Promise<void> {
  await fillSeedFixture(db);
  for (let i = 0; i < n; i++) {
    const slug = `notes/note-${String(i).padStart(3, '0')}`;
    await db.putPage(slug, { type: 'note', title: `Note ${i}`, compiled_truth: `Body ${i} about widgets ${'x'.repeat(i * 30)}`, timeline: '' });
    if (i > 0) await db.addLink(slug, `notes/note-${String(i - 1).padStart(3, '0')}`, 'follows', 'mentions');
  }
}

interface Hooks {
  /** Inside the piece, after its settings and before its read (a statement of its own: the backend is active). */
  setup?(relation: string, tx: BrainEngine): Promise<void>;
  /** Right before the piece's keyset read (`__rn`), in the same transaction. */
  read?(relation: string, tx: BrainEngine): Promise<void>;
  /** After the piece's callback returned, before the driver sends COMMIT. */
  commit?(relation: string, tx: BrainEngine): Promise<void>;
  /** After each import call, outside any primary transaction (the store write). */
  beforeImport?(relation: string, call: number): Promise<void>;
}

/** The primary the seed sees: its transactions run the hooks; the seed's own backends are registered with the sampler. */
function instrumented(base: BrainEngine, h: Hooks, state: { relation: string; pids: Set<number> }): BrainEngine {
  return Object.create(base, {
    transaction: {
      value: (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => base.transaction(async tx => {
        const wrapped = Object.create(tx, {
          executeRaw: {
            value: async (q: string, params?: unknown[], o?: unknown) => {
              // The read hook stands in for a slow data read, so its statements carry the read's own options (the
              // piece's deadline signal) exactly as the read does.
              if (typeof q === 'string' && q.includes('__rn')) {
                await h.read?.(state.relation, Object.create(wrapped, {
                  executeRaw: { value: (q2: string, p2?: unknown[], o2?: object) => (tx.executeRaw as (...x: unknown[]) => Promise<unknown>).call(tx, q2, p2, { ...(o as object), ...o2 }) },
                }) as BrainEngine);
              }
              return (tx.executeRaw as (...x: unknown[]) => Promise<unknown>).call(tx, q, params, o);
            },
          },
        }) as BrainEngine;
        const out = await fn(wrapped);
        await h.commit?.(state.relation, wrapped);
        return out;
      }, opts as never),
    },
  }) as BrainEngine;
}

interface SeedRun { events: PieceEvent[]; error: unknown; record: Awaited<ReturnType<typeof runPieceSeed>>['record'] | null; dir: string }

async function seedPieces(primary: BrainEngine, dir: string, h: Hooks = {}, extra: Partial<PieceSeedOptions> = {}, faults: PieceFaults = {}): Promise<SeedRun> {
  const state = { relation: '', pids: new Set<number>() };
  const events: PieceEvent[] = [];
  const store = await openRustStore(addon, join(dir, 'store')) as unknown as Store;
  try {
    const record = (await runPieceSeed(instrumented(primary, h, state), store, {
      dir, storePath: join(dir, 'store'), brain: 'host', primaryEngine: 'postgres', addonBuild: 'test-build', batchRows: 3, budgetMs: null, pieceMaxBytes: 4_000, ...extra,
      onEvent: e => events.push(e),
      faults: {
        inPiece: async (relation, tx) => {
          state.relation = relation;
          const [row] = await tx.executeRaw<{ pid: number | string }>('SELECT pg_backend_pid() AS pid');
          const pid = Number(row!.pid);
          sampler?.watch.add(pid);
          await h.setup?.(relation, tx);
          await faults.inPiece?.(relation, tx);
        },
        beforeImport: async (relation, call) => { await h.beforeImport?.(relation, call); await faults.beforeImport?.(relation, call); },
        afterImport: faults.afterImport, beforeWrite: faults.beforeWrite,
      },
    })).record;
    return { events, error: null, record, dir };
  } catch (error) {
    return { events, error, record: null, dir };
  } finally {
    await store.close();
  }
}

const fixtureRows = PAGES + 2;
async function storeHasAllPages(dir: string): Promise<void> {
  expect(readSeedRecord(dir)?.relations.pages?.imported).toBe(fixtureRows);
  expect(readSeedRecord(dir)?.relations.links?.imported).toBe(PAGES); // the fixture link and the PAGES-1 chain links
}

const arms: Array<{ arm: Arm; needs: ReadonlyArray<readonly [boolean, string]> }> = [
  { arm: 'direct', needs: [[hasDatabase(), 'DATABASE_URL'], [HAVE_ADDON, 'the Rust addon (bun run rust:build)']] },
  { arm: 'pgbouncer', needs: [[hasDatabase(), 'DATABASE_URL'], [HAVE_ADDON, 'the Rust addon (bun run rust:build)'], [!!PGBOUNCER_URL, 'GBRAIN_PGBOUNCER_URL (a transaction-mode pgbouncer)']] },
];

for (const { arm, needs } of arms) {
  evidenceSuite(`shadow seed piece cap on Postgres, ${arm === 'direct' ? 'read directly' : 'through a transaction-mode pgbouncer'}`, needs, () => {
    beforeAll(async () => {
      template = await persistencePostgresTemplate(process.env.DATABASE_URL!);
      addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    }, 120_000);
    afterAll(async () => { await template.dispose(); });
    beforeEach(async () => {
      ({ engine, close } = await template.clone());
      database = String((await engine.executeRaw<{ db: string }>('SELECT current_database() AS db'))[0]!.db);
      if (arm === 'pgbouncer') {
        const url = new URL(PGBOUNCER_URL!); url.pathname = `/${database}`;
        bouncer = new PostgresEngine();
        await bouncer.connect({ engine: 'postgres', database_url: url.toString(), poolSize: 4 } as never);
      }
      sampler = Sampler.start(process.env.DATABASE_URL!, database);
    }, 60_000);
    afterEach(async () => {
      for (const pid of toRelease.splice(0)) { try { signalBackend(pid, 'SIGCONT'); } catch { /* gone */ } }
      await sampler?.stop(); sampler = null;
      await bouncer?.disconnect(); bouncer = null;
      await close();
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    }, 60_000);
    const primary = (): BrainEngine => (arm === 'pgbouncer' ? bouncer! : engine);

    evTest('the arm is what it says: the pgbouncer arm goes through a pooler with prepared statements off, the direct arm does not', async () => {
      const [row] = await primary().executeRaw<{ port: number | string }>('SELECT inet_server_port() AS port');
      expect(Number(row!.port)).toBe(Number(new URL(process.env.DATABASE_URL!).port)); // both arms end at the same server
      const prepare = (primary() as PostgresEngine).getPoolDiagnostics()?.prepare;
      if (arm === 'pgbouncer') {
        expect(new URL(PGBOUNCER_URL!).port).not.toBe(new URL(process.env.DATABASE_URL!).port);
        expect(prepare).toBe(false); // the engine detected a transaction-mode pooler URL
      } else {
        expect(prepare).not.toBe(false);
      }
    });

    evTest('the release check sees a piece transaction while it is open and not after it ends', async () => {
      let open: { pid: number; xs: string } | null = null;
      const seenOpen: number[] = [];
      for (let i = 0; i < 3; i++) { // three transactions: a start time that is a whole millisecond is a 1-in-1000 chance
        await primary().transaction(async tx => {
          const [row] = await tx.executeRaw<{ pid: number | string; xs: string }>(`SELECT pg_backend_pid() AS pid, ${SEED_XACT_START_SQL} AS xs`);
          open = { pid: Number(row!.pid), xs: row!.xs };
          seenOpen.push((await primary().executeRaw(SEED_RELEASE_POLL_SQL, [open.pid, open.xs])).length);
        }, { readOnly: true });
        const after = open as { pid: number; xs: string } | null;
        expect((await primary().executeRaw(SEED_RELEASE_POLL_SQL, [after!.pid, after!.xs])).length).toBe(0);
      }
      expect(seenOpen).toEqual([1, 1, 1]);
    });

    evTest('the sampler flags a backend that is idle in a transaction (positive control)', async () => {
      const held = postgres(process.env.DATABASE_URL!.replace(/\/[^/]*$/, `/${database}`), { max: 1, prepare: false });
      try {
        await held.begin(async tx => {
          const [{ pid }] = await tx<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
          sampler!.watch.add(Number(pid));
          await sleep(1_200);
        });
      } finally { await held.end({ timeout: 2 }); }
      expect(sampler!.idleTooLong.length).toBeGreaterThan(0);
      expect(sampler!.maxAgeMs).toBeGreaterThan(1_000);
    }, 30_000);

    evTest('with the store import, the setup, the read and COMMIT all slowed, the seed backend is never idle in a transaction and no seed transaction outlives the cap', async () => {
      await fillPages(engine);
      const dir = tempDir();
      const run = await seedPieces(primary(), dir, {
        // Slowed on the relations that hold the fixture's rows; the empty relations' pieces stay fast so the run stays short.
        beforeImport: async r => { if (DATA.has(r)) await sleep(60); }, // the store write: outside every primary transaction
        setup: async (r, tx) => { if (DATA.has(r)) await tx.executeRaw('SELECT pg_sleep(0.12)'); }, // slow setup
        read: async (r, tx) => { if (DATA.has(r)) await tx.executeRaw('SELECT pg_sleep(0.12)'); }, // slow read
        commit: async (r, tx) => { if (DATA.has(r)) await tx.executeRaw('SELECT pg_sleep(0.12)'); }, // slow right before COMMIT (the callback has returned; the driver sends COMMIT next)
      }, { pieceDeadlineMs: 5_000 });
      expect(run.error).toBeNull();
      await storeHasAllPages(dir);
      expect(sampler!.seen.size).toBeGreaterThan(0); // the sampler did see seed transactions
      expect(sampler!.idleTooLong).toEqual([]);
      expect(sampler!.maxAgeMs).toBeLessThan(SEED_PIECE_MAX_MS);
      expect(sampler!.maxAgeMs).toBeGreaterThan(200); // the slowed pieces were really observed at their slow length
      // The constants that make the cap: the client deadline and the server bound sit under the cap, the deadline under the server bound.
      expect(SEED_PIECE_DEADLINE_MS).toBeLessThan(SEED_PIECE_SERVER_TIMEOUT_MS);
      expect(SEED_PIECE_SERVER_TIMEOUT_MS).toBeLessThan(SEED_PIECE_MAX_MS);
      expect((readSeedRecord(dir) as unknown as { copy: { longest_piece_ms: number } }).copy.longest_piece_ms).toBeLessThan(SEED_PIECE_MAX_MS);
    }, 170_000);

    evTest('a lost client (the seed process killed mid-read) releases its backend: a stalled read within the statement timeout, an idle transaction within 5 s', async () => {
      await fillPages(engine, 12);
      const url = arm === 'pgbouncer' ? (() => { const u = new URL(PGBOUNCER_URL!); u.pathname = `/${database}`; return u.toString(); })() : (() => { const u = new URL(process.env.DATABASE_URL!); u.pathname = `/${database}`; return u.toString(); })();
      for (const [mode, deadlineMs, boundMs] of [['idle', 20_000, 5_000 + 3_500], ['active', 6_000, 6_000 + 3_500]] as const) {
        const dir = tempDir();
        const child = spawn(process.execPath, ['--no-env-file', join(import.meta.dir, '..', 'helpers', 'shadow-seed-pieces-child.ts'), url, dir, mode, String(deadlineMs), BUILT], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        child.stdout.on('data', c => { out += String(c); });
        let err = '';
        child.stderr.on('data', c => { err += String(c); });
        const stall = await new Promise<{ pid: number; st: string; it: string }>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error(`the seed child never reached its stall: ${err.slice(0, 300)}`)), 60_000);
          const poll = setInterval(() => {
            const m = out.match(/STALL (\{.*\})/);
            if (m) { clearTimeout(t); clearInterval(poll); resolve(JSON.parse(m[1]!)); }
          }, 50);
        });
        try {
          expect(stall.it).toBe('5s'); // the piece set the idle bound
          expect(stall.st).toBe(`${deadlineMs / 1000}s`); // and a statement timeout equal to its deadline
          await sleep(300);
          expect(await backendHoldsTransaction(Number(stall.pid))).toBe(true); // the backend is really in the piece transaction
        } finally {
          child.kill('SIGKILL'); // the client is gone mid-transaction
        }
        const killedAt = Date.now();
        while (await backendHoldsTransaction(Number(stall.pid)) && Date.now() - killedAt < 30_000) await sleep(200);
        const releasedAfter = Date.now() - killedAt;
        expect(await backendHoldsTransaction(Number(stall.pid))).toBe(false);
        expect(releasedAfter).toBeLessThanOrEqual(boundMs);
        expect(readSeedRecord(dir)).toBeNull(); // the seed never finished
        expect(existsSync(seedProgressPath(dir))).toBe(true); // and its progress file is the resume point
      }
    }, 120_000);

    evTest('a read past the deadline shrinks the piece, and the seed still finishes with every row', async () => {
      await fillPages(engine);
      const dir = tempDir();
      let stalled = 0;
      const run = await seedPieces(primary(), dir, {
        read: async (relation, tx) => { if (relation === 'pages' && stalled++ === 0) await tx.executeRaw('SELECT pg_sleep(30)'); }, // the first pages read never answers in time
      }, { pieceDeadlineMs: 2_000 });
      expect(run.error).toBeNull();
      const pages = run.events.filter(e => e.kind === 'piece' && e.relation === 'pages');
      const limits = pages.map(e => e.limit);
      expect(limits[0]).toBe(50); // piece events are the pieces that finished: the first one is the retry, at half of the 100-row start
      expect(stalled).toBeGreaterThan(1);
      await storeHasAllPages(run.dir);
      expect(sampler!.maxAgeMs).toBeLessThan(SEED_PIECE_MAX_MS);
      expect(sampler!.idleTooLong).toEqual([]);
    }, 120_000);

    evTest('a one-row timeout stops with seed_piece_timeout (one_row), keeps the checkpoint, and a rerun resumes and finishes', async () => {
      await fillPages(engine, 10);
      const dir = tempDir();
      let stall = true;
      const first = await seedPieces(primary(), dir, {
        read: async (relation, tx) => { if (stall && relation === 'pages') await tx.executeRaw('SELECT pg_sleep(30)'); },
      }, { pieceDeadlineMs: 1_000 });
      expect(first.error).toBeInstanceOf(SeedStop);
      const stop = first.error as SeedStop;
      expect(stop.code).toBe('seed_piece_timeout');
      expect(stop.reason).toBe('one_row');
      expect(existsSync(seedProgressPath(dir))).toBe(true);
      const kept = JSON.parse(readFileSync(seedProgressPath(dir), 'utf8')) as { copy?: { runs?: Array<{ stop: string | null }> } };
      expect(kept.copy?.runs?.at(-1)?.stop).toBe('seed_piece_timeout'); // the stop is on the durable record
      expect(readSeedRecord(dir)).toBeNull();
      expect(first.events.filter(e => e.kind === 'piece' && e.relation === 'pages').length).toBe(0); // no pages piece ever completed
      stall = false; // the primary is healthy again
      const second = await seedPieces(primary(), dir, {}, {});
      expect(second.error).toBeNull();
      expect(second.record?.copy.runs.length).toBe(2);
      expect(readSeedRecord(dir)?.relations.pages?.imported).toBe(12);
      expect(existsSync(seedProgressPath(dir))).toBe(false);
    }, 120_000);

    evTest('a deadline that lands on a statement without the cancel fence waits until the server ends the transaction, then shrinks the piece like any timeout', async () => {
      await fillPages(engine);
      const dir = tempDir();
      let stalled = 0;
      const run = await seedPieces(primary(), dir, {
        // The first pages read runs a statement without the deadline fence, as the driver's ROLLBACK after a server
        // statement timeout does, so the driver cannot confirm the cancel; the server's statement_timeout still ends it.
        read: async (relation, tx) => { if (relation === 'pages' && stalled++ === 0) await tx.executeRaw('SELECT pg_sleep(30)', undefined, { signal: undefined }); },
      }, { pieceDeadlineMs: 2_000 });
      expect(run.error).toBeNull();
      expect(stalled).toBeGreaterThan(1);
      await storeHasAllPages(run.dir);
      expect(sampler!.idleTooLong).toEqual([]);
    }, 120_000);

    // A stalled COMMIT is made with SIGSTOP on the backend, so it needs a server this OS user runs (the local setup) or the
    // server's container named by GBRAIN_TEST_SEED_PG_CONTAINER (CI), where the signal goes through docker exec.
    evTestNeeds('a COMMIT that stalls on a stopped backend: the seed stops with seed_piece_timeout (cancel_unconfirmed) and never starts the next piece on it; freed, a rerun finishes', [[LOCAL_BACKENDS, 'a PostgreSQL server run by this OS user, or its container in GBRAIN_TEST_SEED_PG_CONTAINER (the test sends SIGSTOP to one backend)']], async () => {
      await fillPages(engine, 10);
      const dir = tempDir();
      let pid = 0;
      const t0 = Date.now();
      const run = await seedPieces(primary(), dir, {
        commit: async (relation, tx) => {
          if (relation !== 'pages' || pid) return;
          const [row] = await tx.executeRaw<{ pid: number | string }>('SELECT pg_backend_pid() AS pid');
          pid = Number(row!.pid);
          toRelease.push(pid);
          signalBackend(pid, 'SIGSTOP');
        },
      }, { pieceDeadlineMs: 1_500 });
      const elapsed = Date.now() - t0;
      signalBackend(pid, 'SIGCONT');
      expect(run.error).toBeInstanceOf(SeedStop);
      const stop = run.error as SeedStop;
      expect(stop.code).toBe('seed_piece_timeout');
      expect(stop.reason).toBe('cancel_unconfirmed');
      expect(elapsed).toBeGreaterThanOrEqual(1_500); // not before the deadline
      expect(elapsed).toBeLessThan(1_500 + SEED_CANCEL_CONFIRM_MS + 5_000);
      expect(existsSync(seedProgressPath(dir))).toBe(true);
      // Freed, the backend lets go, and a rerun resumes and finishes.
      const until = Date.now() + 10_000;
      while (await backendHoldsTransaction(pid) && Date.now() < until) await sleep(200);
      const again = await seedPieces(primary(), dir, {}, {});
      expect(again.error).toBeNull();
      expect(readSeedRecord(dir)?.relations.pages?.imported).toBe(12);
    }, 120_000);

    evTest('the seed leaves no backend of its own holding a transaction when it ends', async () => {
      await fillPages(engine, 6);
      const dir = tempDir();
      const run = await seedPieces(primary(), dir, {});
      expect(run.error).toBeNull();
      await sleep(300);
      const admin = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
      try {
        const rows = await admin`SELECT pid, state FROM pg_stat_activity WHERE datname = ${database} AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`;
        expect(rows.length).toBe(0);
      } finally { await admin.end({ timeout: 2 }); }
      expect(readdirSync(dir).filter(n => n.startsWith('seed-progress'))).toEqual([]);
    }, 60_000);
  });
}

/**
 * A policy committed between a piece's snapshot and its lock of the marks. With repeatable read as the login's default,
 * the snapshot is fixed by the piece's first non-utility statement: `gbrain_owner_only_marks_denied` then reads the old
 * policy while row-level security filters the marks read by the new one, so the piece records the marks as copied with
 * rows missing, and a later run by a login that reads them all publishes that store. The lock comes first, so the policy
 * change commits before the snapshot (the check sees it) or waits for the piece.
 */
evidenceSuite('piece seed: a policy tightened between the snapshot and the lock (Postgres)', [[hasDatabase(), 'DATABASE_URL'], [HAVE_ADDON, 'the Rust addon (bun run rust:build)']], () => {
  const DATABASE_URL = process.env.DATABASE_URL;
  const READER = `gbrain_seed_reader_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const POLICY = `${READER}_marks`;
  // The piece locks every table it reads in one statement, the marks among them (seed-reads.ts).
  const LOCK = /^LOCK TABLE .*\bowner_only_marks\b/;
  let admin: PostgresEngine;
  let reader: PostgresEngine;
  let closeRace: () => Promise<void>;

  beforeAll(async () => {
    let url = '';
    ({ engine: admin, databaseUrl: url, close: closeRace } = await isolatedPersistencePostgres(DATABASE_URL!));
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
    await closeRace?.();
    const owner = new PostgresEngine();
    await owner.connect({ engine: 'postgres', database_url: DATABASE_URL!, poolSize: 1 } as never);
    await owner.executeRaw(`DROP ROLE IF EXISTS ${READER}`).catch(() => undefined);
    await owner.executeRaw(`DROP ROLE IF EXISTS ${READER}_grp`).catch(() => undefined);
    await owner.disconnect();
  }, 60_000);

  // Postgres checks role membership against the live catalog, and no table lock holds it still. A membership revoked
  // just for the finish-line read of the marks (their highest key) and granted back before the seed's last check hid
  // every mark from that read: the seed recorded the marks as empty and published a store without them.
  evTest('a membership revoked for the finish-line read of the marks only stops the seed instead of publishing it without them', async () => {
    const GROUP = `${READER}_grp`;
    await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
    await admin.executeRaw(`CREATE ROLE ${GROUP} NOLOGIN`);
    await admin.executeRaw(`GRANT ${GROUP} TO ${READER}`);
    await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks TO ${GROUP}`);
    const FINISH = /\bowner_only_marks\b"? AS t\b[\s\S]*\bDESC LIMIT 1\b/;
    let revoked = false;
    const wrap = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
        return async (sql: string, params?: unknown[], o?: unknown) => {
          const run = () => (target.executeRaw as (s: string, p?: unknown[], x?: unknown) => Promise<unknown>)(sql, params ?? [], o);
          if (revoked || !FINISH.test(sql)) return run();
          revoked = true;
          await admin.executeRaw(`REVOKE ${GROUP} FROM ${READER}`);
          try { return await run(); } finally { await admin.executeRaw(`GRANT ${GROUP} TO ${READER}`); }
        };
      },
    });
    const racing = new Proxy(reader as unknown as BrainEngine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>, o?: unknown) => (target.transaction as (f: (tx: BrainEngine) => Promise<T>, x?: unknown) => Promise<T>)((tx) => fn(wrap(tx)), o);
        const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const dir = tempDir();
    const store = await openRustStore(await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } }), join(dir, 'store'));
    try {
      const run: PieceSeedOptions = { dir, storePath: join(dir, 'store'), brain: 'host', primaryEngine: 'postgres', seedId: 'seed-member', addonBuild: 'test-build', batchRows: 3, budgetMs: null };
      let error: unknown = null;
      try { await runPieceSeed(racing, store as unknown as PieceTarget, run); } catch (e) { error = e; }
      expect(revoked).toBe(true);
      const outcome = error === null
        ? { code: null, published: readSeedRecord(dir) !== null, marks: (await store.relationDigest('seed-member', 'owner_only_marks', null, null)).rows }
        : { code: (error as { code?: unknown }).code, published: readSeedRecord(dir) !== null, marks: null };
      expect(outcome).toEqual({ code: 'seed_marks_unreadable', published: false, marks: null });
      // The membership is back: the next run copies the mark.
      await runPieceSeed(reader, store as unknown as PieceTarget, run);
      expect(readSeedRecord(dir)).not.toBeNull();
      expect((await store.relationDigest('seed-member', 'owner_only_marks', null, null)).rows).toBe(1);
    } finally {
      await store.close();
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks TO ${READER}`);
    }
  }, 120_000);

  evTest('a policy tightened before the marks lock stops the seed, and a later run copies every mark', async () => {
    expect((await reader.executeRaw<{ default_transaction_isolation: string }>(`SHOW default_transaction_isolation`))[0]?.default_transaction_isolation).toBe('repeatable read');
    let tightened = false;
    // The owner's ALTER POLICY ... USING (false) runs once, just before the first lock of the marks, and commits: no
    // lock blocks it yet.
    const wrap = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
        return async (sql: string, params?: unknown[], o?: unknown) => {
          if (!tightened && LOCK.test(sql)) {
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
    const store = await openRustStore(await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } }), join(dir, 'store'));
    try {
      const run: PieceSeedOptions = { dir, storePath: join(dir, 'store'), brain: 'host', primaryEngine: 'postgres', seedId: 'seed-race', addonBuild: 'test-build', batchRows: 3, budgetMs: null };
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

  // A table the login reads only in part (row-level security) would show the seed fewer rows than the primary holds. The
  // piece seed refuses it with the typed refusal the single-snapshot seed gives (seed_reads_limited), as the one stop
  // that names the tables; nothing reaches the store before the preflight's check.
  const INPUTS = `${READER}_read`;
  const limitInputs = (using: string): Promise<unknown> => admin.executeRaw(`ALTER POLICY ${INPUTS} ON derivation_inputs USING (${using})`);
  const addInput = (): Promise<unknown> => admin.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('pages', '1', 'pages', '2')`);

  /** Each case starts from a login that reads every row. */
  const reset = async (): Promise<void> => {
    await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
    await admin.executeRaw(`GRANT SELECT ON derivation_inputs TO ${READER}`);
    await limitInputs('true');
    await admin.executeRaw(`DELETE FROM derivation_inputs`);
  };

  async function pieceSeed(primary: BrainEngine, extra: Partial<PieceSeedOptions> = {}, faults: PieceFaults = {}): Promise<{ error: unknown; dir: string; store: Store }> {
    const dir = tempDir();
    const store = await openRustStore(await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } }), join(dir, 'store')) as unknown as Store;
    try {
      await runPieceSeed(primary, store, { dir, storePath: join(dir, 'store'), brain: 'host', primaryEngine: 'postgres', addonBuild: 'test-build', batchRows: 3, budgetMs: null, faults, ...extra });
      return { error: null, dir, store };
    } catch (error) {
      return { error, dir, store };
    }
  }

  evTest('a table whose reads are limited: a filtered derivation_inputs policy refuses the seed before any row, naming the table and the way out', async () => {
    await reset();
    await addInput();
    await limitInputs('false');
    expect((await reader.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM derivation_inputs`))[0]!.n).toBe('0');
    const { error, dir, store } = await pieceSeed(reader);
    try {
      expect(error).toMatchObject({ code: 'seed_reads_limited', tables: ['public.derivation_inputs'], role: READER, schema: 'public', outcome: 'none' });
      expect((error as { toJSON(): Record<string, unknown> }).toJSON()).toMatchObject({ doc: 'rust/docs/store/seed.md#seed_reads_limited', fix: expect.stringContaining('authorized complete-read login') });
      expect(readSeedRecord(dir)).toBeNull();
    } finally { await store.close(); }
  }, 120_000);

  evTest('a table whose reads are limited: a table the login cannot select is refused without a lock attempt on it', async () => {
    await reset();
    await addInput();
    await admin.executeRaw(`REVOKE SELECT ON derivation_inputs FROM ${READER}`);
    const log: string[] = [];
    const wrap = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
        return async (sql: string, params?: unknown[], o?: unknown) => { log.push(sql); return (target.executeRaw as (s: string, p?: unknown[], x?: unknown) => Promise<unknown>)(sql, params ?? [], o); };
      },
    });
    const logged = new Proxy(reader as unknown as BrainEngine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>, o?: unknown) => (target.transaction as (f: (tx: BrainEngine) => Promise<T>, x?: unknown) => Promise<T>)((tx) => fn(wrap(tx)), o);
        const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const { error, dir, store } = await pieceSeed(logged);
    try {
      expect(error).toMatchObject({ code: 'seed_reads_limited', tables: ['public.derivation_inputs'], outcome: 'none' });
      expect(log.filter(sql => /^LOCK TABLE /.test(sql)).some(sql => sql.includes('derivation_inputs'))).toBe(false);
      expect(readSeedRecord(dir)).toBeNull();
    } finally { await store.close(); }
  }, 120_000);

  evTest('a table whose reads are limited: a policy that limits a table after rows reached the store stops the next piece with outcome partial and publishes nothing', async () => {
    await reset();
    let limited = false;
    const { error, dir, store } = await pieceSeed(reader, {}, {
      afterImport: async () => {
        if (limited) return;
        limited = true;
        await limitInputs('false');
      },
    });
    try {
      expect(limited).toBe(true);
      expect(error).toMatchObject({ code: 'seed_reads_limited', tables: ['public.derivation_inputs'], outcome: 'partial' });
      expect(readSeedRecord(dir)).toBeNull();
      // The progress file keeps the copied rows: the run is resumable once the login reads every row.
      expect(existsSync(seedProgressPath(dir))).toBe(true);
      await limitInputs('true');
      await runPieceSeed(reader, store, { dir, storePath: join(dir, 'store'), brain: 'host', primaryEngine: 'postgres', addonBuild: 'test-build', batchRows: 3, budgetMs: null });
      expect(readSeedRecord(dir)).not.toBeNull();
    } finally { await store.close(); }
  }, 120_000);
});

