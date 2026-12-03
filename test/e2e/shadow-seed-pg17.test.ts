/**
 * The PG17 `transaction_timeout` branch of the piece cap (src/shadow/seed-pieces.ts), proved with the client timer disabled.
 *
 * Protects: on Postgres 17+ the piece sets `transaction_timeout` to SEED_PIECE_SERVER_TIMEOUT_MS (58 s) and the SERVER ends
 * a piece that never answers: the piece's own client deadline is set to ten minutes here, so neither the client timer nor
 * `statement_timeout` can end the stalled read, and its transaction is still gone before SEED_PIECE_MAX_MS (60 s). The seed
 * then goes on and finishes with every row.
 * Regression it catches: a PG17 piece that does not set `transaction_timeout`, or sets it above the cap, so only the client
 * deadline stands between a hung read and a long-lived transaction.
 *
 * Needs GBRAIN_TEST_SEED_PG17_URL (a Postgres 17+ server, e.g. postgresql://postgres@127.0.0.1:5546/gbrain_test; the test
 * creates and drops databases of its own on it) and the addon. In the evidence lane a missing prerequisite FAILS the case.
 * The case takes about a minute: it waits out the 58 s server bound.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../../src/core/rust-engine/store.ts';
import { runPieceSeed, SEED_PIECE_MAX_MS, SEED_PIECE_SERVER_TIMEOUT_MS, type PieceEvent, type PieceTarget } from '../../src/shadow/seed-pieces.ts';
import { readSeedRecord } from '../../src/shadow/seed.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { evidenceSuite, evTest } from '../helpers/seed-evidence.ts';
import { Sampler } from '../helpers/seed-pg-probe.ts';
import { fillSeedFixture } from '../helpers/shadow-seed-fixture.ts';
import { notePrerequisiteSkip } from '../helpers/prerequisite-skip.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON) notePrerequisiteSkip('GBRAIN_TEST_REQUIRE_RUST_ADDON', import.meta.path);
if (!HAVE_ADDON && (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' || process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1')) {
  throw new Error(`the Rust addon is required here (GBRAIN_TEST_RUST_ADDON_REQUIRED or GBRAIN_TEST_REQUIRE_RUST_ADDON is 1) but ${BUILT} does not exist; run bun run rust:build`);
}
const PG17_URL = process.env.GBRAIN_TEST_SEED_PG17_URL;
// The arm reads only this server, never DATABASE_URL, so a missing PG17 URL is a whole-file prerequisite skip like the addon.
if (!PG17_URL) notePrerequisiteSkip('GBRAIN_TEST_REQUIRE_SEED_PG17', import.meta.path);
if (!PG17_URL && process.env.GBRAIN_TEST_REQUIRE_SEED_PG17 === '1') {
  throw new Error('a Postgres 17+ server is required here (GBRAIN_TEST_REQUIRE_SEED_PG17 is 1) but GBRAIN_TEST_SEED_PG17_URL is not set');
}

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;
let addon: RustAddon;
let sampler: Sampler | null = null;
const dirs: string[] = [];

evidenceSuite('shadow seed piece cap on Postgres 17 (transaction_timeout, client timer disabled)', [
  [!!PG17_URL, 'GBRAIN_TEST_SEED_PG17_URL (a Postgres 17+ server)'], [HAVE_ADDON, 'the Rust addon (bun run rust:build)'],
], () => {
  beforeAll(async () => {
    template = await persistencePostgresTemplate(PG17_URL!);
    addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
  afterEach(async () => {
    await sampler?.stop(); sampler = null;
    await close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  }, 60_000);

  evTest('the server ends a read that never answers at 58 s, the piece is under the 60 s cap, and the seed finishes', async () => {
    const version = Number((await engine.executeRaw<{ server_version_num: string }>('SHOW server_version_num'))[0]!.server_version_num);
    expect(version).toBeGreaterThanOrEqual(170000);
    const database = String((await engine.executeRaw<{ db: string }>('SELECT current_database() AS db'))[0]!.db);
    sampler = Sampler.start(PG17_URL!, database);
    await fillSeedFixture(engine);
    for (let i = 0; i < 10; i++) await engine.putPage(`notes/note-${i}`, { type: 'note', title: `Note ${i}`, compiled_truth: `Body ${i}`, timeline: '' });

    const dir = mkdtempSync(join(tmpdir(), 'gbrain-seed-pg17-')); dirs.push(dir);
    const store = await openRustStore(addon, join(dir, 'store')) as unknown as PieceTarget & { close(): Promise<void> };
    const events: PieceEvent[] = [];
    const shown: string[] = [];
    const settings: Array<{ relation: string; tt: string; st: string }> = [];
    let current = '';
    let stalledAt = 0;
    let stalledFor = 0;
    // The stall: the first pages read is a pg_sleep far past every bound the seed itself sets by client or by statement.
    const stalling = Object.create(engine, {
      transaction: {
        value: (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => engine.transaction(async tx => {
          const wrapped = Object.create(tx, {
            executeRaw: {
              value: async (q: string, ...a: unknown[]) => {
                if (typeof q === 'string' && q.includes('__rn') && !stalledAt && current === 'pages') {
                  stalledAt = Date.now();
                  try { await tx.executeRaw('SELECT pg_sleep(180)'); } finally { stalledFor = Date.now() - stalledAt; }
                }
                return (tx.executeRaw as (...x: unknown[]) => Promise<unknown>).call(tx, q, ...a);
              },
            },
          }) as BrainEngine;
          return fn(wrapped);
        }, opts as never),
      },
    }) as BrainEngine;
    let error: unknown = null;
    try {
      await runPieceSeed(stalling, store, {
        dir, storePath: join(dir, 'store'), brain: 'host', primaryEngine: 'postgres', addonBuild: 'test-build', batchRows: 3, budgetMs: null, pieceMaxBytes: 4_000,
        pieceDeadlineMs: 600_000, // ten minutes: the client timer and statement_timeout cannot end the stalled read
        onEvent: e => events.push(e),
        faults: {
          inPiece: async (relation, tx) => {
            current = relation;
            const [row] = await tx.executeRaw<{ pid: number | string; tt: string; st: string }>(`SELECT pg_backend_pid() AS pid, current_setting('transaction_timeout') AS tt, current_setting('statement_timeout') AS st`);
            sampler!.watch.add(Number(row!.pid));
            settings.push({ relation, tt: row!.tt, st: row!.st });
            shown.push(relation);
          },
        },
      });
    } catch (e) { error = e; } finally { await store.close(); }

    expect(error).toBeNull();
    // Every piece of a PG17 server carries the 58 s server bound; the client deadline set beside it was ten minutes.
    const copying = settings.filter(s => s.relation !== 'preflight'); // the preflight pieces run before the server version is known
    expect(copying.length).toBeGreaterThan(3);
    expect(copying.map(s => [s.relation, s.tt]).filter(([, tt]) => tt !== `${SEED_PIECE_SERVER_TIMEOUT_MS / 1000}s`)).toEqual([]);
    expect(copying.every(s => s.st === '10min')).toBe(true);
    // The stalled read was ended by the server, near its bound, not by anything the client or the statement set.
    expect(stalledAt).toBeGreaterThan(0);
    expect(stalledFor).toBeGreaterThan(SEED_PIECE_SERVER_TIMEOUT_MS - 3_000);
    expect(stalledFor).toBeLessThan(SEED_PIECE_MAX_MS);
    expect(sampler!.maxAgeMs).toBeLessThan(SEED_PIECE_MAX_MS);
    expect(sampler!.maxAgeMs).toBeGreaterThan(SEED_PIECE_SERVER_TIMEOUT_MS - 3_000);
    expect(readSeedRecord(dir)?.relations.pages?.imported).toBe(12);
  }, 170_000);
});
