/**
 * The piece seed (src/shadow/seed-pieces.ts) from a real PGLite primary into a real Rust store.
 *
 * Protects: a seed copied in bounded pieces holds the same store digests as the one-snapshot seed; a seed stopped
 * at any point resumes from its durable progress and ends identical to a one-shot seed; a crash after an import call
 * committed but before its checkpoint is settled through the store receipt and replays through `replaceInterval`
 * with exact counters; the byte budget cuts a piece in SQL; a progress file that is damaged, a symlink or bound to
 * another store is refused with its own reason; the partial marker stays until seed.json is durable.
 * Regression it catches: a resume that re-imports or skips rows, counters that drift after a crash, a piece that
 * reads the whole relation, a progress file trusted from another store.
 *
 * Needs the addon `bun run rust:build` writes; skips without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1 makes that an
 * error). Postgres (the hard cap, pgbouncer): test/e2e/shadow-seed-pieces.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { appendCallRecord, CALL_LOG_DAY_BYTES, CALL_LOG_KEEP_DAYS, type CallRecord } from '../src/shadow/call-log.ts';
import { readPiece, RowTooLarge, runPieceSeed, SeedStop, type PieceSeedOptions, type PieceTarget } from '../src/shadow/seed-pieces.ts';
import { progressShapeError, readSeedIncomplete, readSeedProgress, seedPartialView, seedProgressPath } from '../src/shadow/seed-progress.ts';
import { readSeedRecord } from '../src/shadow/seed.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { fillSeedFixture, primaryDigests } from './helpers/shadow-seed-fixture.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

let primary: PGLiteEngine;
let addon: RustAddon | undefined;
const dirs: string[] = [];

beforeAll(async () => {
  primary = new PGLiteEngine();
  await primary.connect({});
  await primary.initSchema();
});
afterAll(async () => { await primary.disconnect(); });
beforeEach(async () => { await resetPgliteState(primary); });
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-seed-pieces-'));
  dirs.push(d);
  return d;
}

async function rustAddon(): Promise<RustAddon> {
  addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  return addon;
}

/** More rows than one import call, across pages, links, tags, timeline, facts and chunks. */
async function fillMany(n = 30): Promise<void> {
  await fillSeedFixture(primary);
  for (let i = 0; i < n; i++) {
    const slug = `notes/note-${String(i).padStart(3, '0')}`;
    await primary.putPage(slug, { type: 'note', title: `Note ${i}`, compiled_truth: `Body ${i} about widgets ${'x'.repeat(i * 40)}`, timeline: '' });
    await primary.addTag(slug, `tag-${i % 4}`);
    if (i > 0) await primary.addLink(slug, `notes/note-${String(i - 1).padStart(3, '0')}`, 'follows', 'mentions');
    await primary.addTimelineEntry(slug, { date: '2026-03-01', source: 'note', summary: `entry ${i}` });
  }
}

type Store = PieceTarget & { close(): Promise<void> };

async function open(dir: string): Promise<Store> {
  return await openRustStore(await rustAddon(), join(dir, 'store')) as unknown as Store;
}

function opts(dir: string, extra: Partial<PieceSeedOptions> = {}): PieceSeedOptions {
  return { dir, storePath: join(dir, 'store'), brain: 'host', primaryEngine: 'pglite', addonBuild: 'test-build', batchRows: 3, budgetMs: null, pieceMaxBytes: 2_000, ...extra };
}

/** Per relation, the store's digest over every entry: two stores with equal maps hold the same rows. */
async function storeDigests(store: Store, seedId: string, relations: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of relations) {
    const d = await store.relationDigest(seedId, r, null, null);
    out[r] = `${d.rows}:${d.digest}`;
  }
  return out;
}

async function seedOnce(dir: string, extra: Partial<PieceSeedOptions> = {}) {
  const store = await open(dir);
  try {
    const res = await runPieceSeed(primary, store, opts(dir, extra));
    const relations = Object.keys(res.record.relations).filter(r => !res.record.relations[r]!.absent);
    return { ...res, digests: await storeDigests(store, res.record.seed_id, relations) };
  } finally {
    await store.close();
  }
}

/** Counters that must agree between a one-shot seed and any resumed or crash-settled one. */
function counters(r: Awaited<ReturnType<typeof seedOnce>>['record']) {
  return Object.fromEntries(Object.entries(r.relations).map(([k, v]) => [k, { rows_read: v.rows_read, imported: v.imported, skipped: v.skipped, dropped: v.dropped, unmapped: v.unmapped_columns }]));
}

describe('piece seed', () => {
  withAddon('a piece seed finishes, writes nothing to the primary and removes its progress and marker', async () => {
    await fillMany();
    const before = await primaryDigests(primary);
    const dir = tempDir();
    const { record, resumed } = await seedOnce(dir);
    expect(await primaryDigests(primary)).toEqual(before);
    expect(resumed).toBe(false);
    expect(record.copy.mode).toBe('pieces');
    expect(record.copy.pieces).toBeGreaterThan(Object.keys(record.relations).length);
    expect(record.relations.pages!.rows_read).toBe(32);
    expect(record.relations.pages!.imported).toBe(32);
    expect(existsSync(seedProgressPath(dir))).toBe(false);
    expect(readSeedIncomplete(dir)).toBeNull();
    expect(readSeedRecord(dir)?.seed_id).toBe(record.seed_id);
    expect(record.convergence.catch_up).toBe('required');
    expect(record.restore_detection).toBe(false);
  });

  withAddon('a seed stopped after every few calls resumes to the same store as a one-shot seed', async () => {
    await fillMany();
    const one = await seedOnce(tempDir(), { seedId: 'seed-fixed' });
    const dir = tempDir();
    let runs = 0;
    for (;;) {
      runs++;
      const ac = new AbortController();
      let calls = 0;
      try {
        const res = await seedOnce(dir, { seedId: 'seed-fixed', signal: ac.signal, faults: { afterImport: () => { if (++calls === 2) ac.abort(); } } });
        expect(res.digests).toEqual(one.digests);
        expect(counters(res.record)).toEqual(counters(one.record));
        expect(res.resumed).toBe(true);
        break;
      } catch (e) {
        expect(e).toBeInstanceOf(SeedStop);
        expect((e as SeedStop).code).toBe('seed_interrupted');
        expect(readSeedProgress(dir, null, { keep: true }).kind).toBe('ok');
        expect(readSeedIncomplete(dir)).not.toBeNull();
      }
      expect(runs).toBeLessThan(200);
    }
    expect(runs).toBeGreaterThan(3);
  });

  withAddon('a crash after a committed call and before its checkpoint replays it with exact counters', async () => {
    await fillMany();
    const one = await seedOnce(tempDir(), { seedId: 'seed-crash' });
    const dir = tempDir();
    // The process "dies" right after the 3rd import call commits: the intent is on disk, the checkpoint is not.
    class Crash extends Error {}
    let calls = 0;
    await expect(seedOnce(dir, { seedId: 'seed-crash', faults: { afterImport: () => { if (++calls === 3) throw new Crash('kill'); } } })).rejects.toBeInstanceOf(Crash);
    const read = readSeedProgress(dir, null, { keep: true });
    expect(read.kind === 'ok' && read.progress.intent !== null).toBe(true);
    const res = await seedOnce(dir, { seedId: 'seed-crash' });
    expect(res.digests).toEqual(one.digests);
    expect(counters(res.record)).toEqual(counters(one.record));
    expect(res.record.copy.uncertain.length).toBe(1);
    expect(['replayed', 'witness']).toContain(res.record.copy.uncertain[0]!.outcome);
  });

  withAddon('two crashes on separate runs each leave their own uncertain record and the counters stay exact', async () => {
    await fillMany();
    const one = await seedOnce(tempDir(), { seedId: 'seed-two' });
    const dir = tempDir();
    class Crash extends Error {}
    for (const at of [2, 4]) {
      let calls = 0;
      await expect(seedOnce(dir, { seedId: 'seed-two', faults: { afterImport: () => { if (++calls === at) throw new Crash('kill'); } } })).rejects.toBeInstanceOf(Crash);
    }
    const res = await seedOnce(dir, { seedId: 'seed-two' });
    expect(res.digests).toEqual(one.digests);
    expect(counters(res.record)).toEqual(counters(one.record));
    expect(res.record.copy.uncertain.length).toBe(2);
  });

  withAddon('a crash before the call commits re-reads the piece and imports it once', async () => {
    await fillMany();
    const one = await seedOnce(tempDir(), { seedId: 'seed-pre' });
    const dir = tempDir();
    class Crash extends Error {}
    let calls = 0;
    await expect(seedOnce(dir, { seedId: 'seed-pre', faults: { beforeImport: () => { if (++calls === 3) throw new Crash('kill'); } } })).rejects.toBeInstanceOf(Crash);
    const res = await seedOnce(dir, { seedId: 'seed-pre' });
    expect(res.digests).toEqual(one.digests);
    expect(counters(res.record)).toEqual(counters(one.record));
    expect(res.record.copy.uncertain.length).toBe(0);
  });

  withAddon('a progress file that is a symlink, damaged or bound to another store is refused with its own reason', async () => {
    await fillMany(4);
    const dir = tempDir();
    const ac = new AbortController();
    await expect(seedOnce(dir, { signal: ac.signal, faults: { afterImport: () => ac.abort() } })).rejects.toBeInstanceOf(SeedStop);
    const path = seedProgressPath(dir);
    const good = readFileSync(path, 'utf8');

    writeFileSync(path, '{not json');
    const damaged = await seedOnce(dir).catch(e => e);
    expect(damaged).toBeInstanceOf(SeedStop);
    expect((damaged as SeedStop).code).toBe('seed_progress_corrupt');
    expect((damaged as SeedStop).reason).toBe('damaged');
    expect(readSeedIncomplete(dir)).not.toBeNull();

    const other = tempDir();
    writeFileSync(join(other, 'p.json'), good);
    rmSync(path, { force: true });
    symlinkSync(join(other, 'p.json'), path);
    const linked = await seedOnce(dir).catch(e => e);
    expect((linked as SeedStop).code).toBe('seed_progress_corrupt');
    expect((linked as SeedStop).reason).toBe('symlink');

    // A new store directory under the same progress: the store it was bound to is gone.
    rmSync(path, { force: true });
    writeFileSync(path, good, { mode: 0o600 });
    rmSync(join(dir, 'store'), { recursive: true, force: true });
    const detached = await seedOnce(dir).catch(e => e);
    expect((detached as SeedStop).code).toBe('seed_progress_mismatch');
    expect((detached as SeedStop).reason).toBe('detached_store');
  });
});

/** Rows that make the store skip (config equal to its defaults), drop (a retired chunk, a different config version) and lose a value (an undated fact). */
async function fillLossy(): Promise<void> {
  await fillMany(12);
  // A fresh brain's config: the store already holds this schema version, so that row is skipped.
  await primary.executeRaw(`INSERT INTO config (key, value) VALUES ('chunk_strategy', 'semantic'), ('embedding_dimensions', '1536'),
    ('embedding_model', 'openai:text-embedding-3-large'), ('engine', 'pglite'), ('version', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [String(LATEST_SCHEMA_VERSION)]);
  for (let i = 0; i < 6; i++) {
    await primary.insertFact({ fact: `undated fact ${i}`, entity_slug: 'people/alice-example', source: 'mcp:remember' }, { source_id: 'default' });
  }
  await primary.executeRaw(`UPDATE facts SET valid_from = NULL`);
  for (const n of [0, 1, 2]) {
    await primary.upsertChunks(`notes/note-00${n}`, [
      { chunk_index: 0, chunk_text: `chunk a ${n}`, chunk_source: 'compiled_truth' },
      { chunk_index: 1, chunk_text: `chunk b ${n}`, chunk_source: 'compiled_truth' },
    ]);
  }
  await primary.executeRaw(`UPDATE content_chunks SET retired_generation = 1 WHERE chunk_index = 1`);
}

async function scratch() {
  const d = tempDir();
  const s = await openRustStore(await rustAddon(), join(d, 'store'));
  return { importRelation: s.importRelation.bind(s), close: async () => { await s.close(); rmSync(d, { recursive: true, force: true }); } };
}

describe('crash accounting', () => {
  withAddon('kills inside calls with a skip, a drop and a value loss, with the primary changed between runs, keep every counter exact', async () => {
    await fillLossy();
    const dir = tempDir();
    class Crash extends Error {}
    const kills: Array<[string, () => Promise<void>]> = [
      ['config', async () => {}],
      ['content_chunks', async () => { await primary.executeRaw(`UPDATE content_chunks SET chunk_text = chunk_text || ' (edited)' WHERE chunk_index = 0`); }],
      ['facts', async () => { await primary.executeRaw(`UPDATE facts SET fact = fact || ' (edited)' WHERE fact LIKE 'undated fact 1%'`); }],
    ];
    for (const [relation, change] of kills) {
      const run = seedOnce(dir, { seedId: 'seed-lossy', scratchStore: scratch, faults: { afterImport: r => { if (r === relation) throw new Crash(relation); } } });
      const got = await run.then(r => `resolved:${relation}:${JSON.stringify(r.record.copy.uncertain)}`, e => e);
      expect(got).toBeInstanceOf(Crash);
      await change();
    }
    const res = await seedOnce(dir, { seedId: 'seed-lossy', scratchStore: scratch });
    // The reference: one uninterrupted seed of the primary as it is now.
    const one = await seedOnce(tempDir(), { seedId: 'seed-lossy', scratchStore: scratch });
    expect(one.record.relations.config!.skipped).toBeGreaterThan(0);
    expect(one.record.relations.content_chunks!.dropped).toBeGreaterThan(0);
    expect(one.record.losses.values.fact_unknown_event_date).toBeGreaterThan(0);
    expect(counters(res.record)).toEqual(counters(one.record));
    expect(res.record.losses.values).toEqual(one.record.losses.values);
    expect(res.digests).toEqual(one.digests);
    expect(res.record.copy.uncertain.map(u => [u.relation, u.outcome])).toEqual([['config', 'witness'], ['content_chunks', 'replayed'], ['facts', 'replayed']]);
  });
});

describe('crash recovery receipts', () => {
  class Crash extends Error {}

  /** A seed run whose store replaceInterval calls are recorded. */
  async function seedCounting(dir: string, extra: Partial<PieceSeedOptions>) {
    const store = await open(dir);
    const replays: number[] = [];
    const real = store.replaceInterval.bind(store);
    store.replaceInterval = async (...a: Parameters<typeof real>) => { replays.push(a[5].length); return await real(...a); };
    try {
      const res = await runPieceSeed(primary, store, opts(dir, extra));
      const relations = Object.keys(res.record.relations).filter(r => !res.record.relations[r]!.absent);
      return { ...res, replays, digests: await storeDigests(store, res.record.seed_id, relations) };
    } finally {
      await store.close();
    }
  }

  /** Crashes right after the `n`th committed pages call; returns the crashed call's interval (ids after `before`, up to `last`). */
  async function crashAtPagesCall(dir: string, seedId: string, n: number): Promise<{ ids: number[] }> {
    let calls = 0;
    await expect(seedOnce(dir, { seedId, faults: { afterImport: r => { if (r === 'pages' && ++calls === n) throw new Crash('kill'); } } })).rejects.toBeInstanceOf(Crash);
    const read = readSeedProgress(dir, null, { keep: true });
    if (read.kind !== 'ok' || !read.progress.intent) throw new Error('no intent');
    const { cursor_before, last_key } = read.progress.intent;
    const rows = await primary.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE id > $1 AND id <= $2 ORDER BY id`, [Number(cursor_before?.[0] ?? 0), Number(last_key[0])]);
    return { ids: rows.map(r => Number(r.id)) };
  }

  withAddon('a second crash after the replay committed, with the interval\'s first row deleted, still settles on the next run', async () => {
    await fillMany();
    const dir = tempDir();
    const { ids } = await crashAtPagesCall(dir, 'seed-rr1', 3);
    await primary.executeRaw(`DELETE FROM pages WHERE id = $1`, [ids[0]!]);
    let replayed = 0;
    await expect(seedOnce(dir, { seedId: 'seed-rr1', faults: { afterReplay: () => { if (++replayed === 1) throw new Crash('second kill'); } } })).rejects.toBeInstanceOf(Crash);
    const res = await seedOnce(dir, { seedId: 'seed-rr1' });
    const one = await seedOnce(tempDir(), { seedId: 'seed-rr1' });
    expect(res.digests).toEqual(one.digests);
    expect(res.record.relations.pages!.rows_read).toBe(one.record.relations.pages!.rows_read);
  });

  withAddon('a replayed page that takes an earlier copied page\'s slug displaces it and the inventory still balances', async () => {
    await fillMany();
    const dir = tempDir();
    const { ids } = await crashAtPagesCall(dir, 'seed-rr2', 3);
    const earlier = await primary.executeRaw<{ id: number; slug: string }>(`SELECT id, slug FROM pages WHERE id < $1 ORDER BY id DESC LIMIT 1`, [ids[0]!]);
    await primary.executeRaw(`DELETE FROM pages WHERE id = $1`, [earlier[0]!.id]);
    await primary.executeRaw(`UPDATE pages SET slug = $1 WHERE id = $2`, [earlier[0]!.slug, ids[ids.length - 1]!]);
    const res = await seedOnce(dir, { seedId: 'seed-rr2' });
    const held = (await primary.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages`))[0]!.n;
    expect(res.digests.pages!.startsWith(`${held}:`)).toBe(true);
    expect(res.record.copy.uncertain.some(u => (u.displaced ?? 0) > 0)).toBe(true);
  });

  withAddon('a recount of a committed config call counts the rows the store committed, not the rows the primary holds now', async () => {
    await fillLossy();
    const dir = tempDir();
    await expect(seedOnce(dir, { seedId: 'seed-rr3', scratchStore: scratch, faults: { afterImport: r => { if (r === 'config') throw new Crash('kill'); } } })).rejects.toBeInstanceOf(Crash);
    const keys = await primary.executeRaw<{ key: string }>(`SELECT key FROM config WHERE key NOT IN ('chunk_strategy','embedding_dimensions','embedding_model','engine','version') ORDER BY key`);
    await primary.executeRaw(`DELETE FROM config WHERE key = $1`, [(keys[0] ?? { key: 'embedding_model' }).key]);
    const res = await seedOnce(dir, { seedId: 'seed-rr3', scratchStore: scratch });
    expect(res.digests.config!.startsWith(`${res.record.relations.config!.rows_read}:`)).toBe(true);
  });

  withAddon('a replay re-reads and replaces an interrupted call in bounded pieces', async () => {
    await fillMany();
    const dir = tempDir();
    const { ids } = await crashAtPagesCall(dir, 'seed-rr4', 2);
    expect(ids.length).toBeGreaterThan(1);
    const res = await seedCounting(dir, { seedId: 'seed-rr4', pieceMaxBytes: 1 });
    const one = await seedOnce(tempDir(), { seedId: 'seed-rr4' });
    expect(res.digests).toEqual(one.digests);
    expect(res.replays.length).toBeGreaterThan(1);
    expect(Math.max(...res.replays)).toBe(1);
  });

  withAddon('a resume whose runtime disk floor fails stops before the crashed call is replayed, and keeps the intent', async () => {
    await fillMany();
    const dir = tempDir();
    await crashAtPagesCall(dir, 'seed-df1', 3);
    const floor = () => { throw new SeedStop('seed_disk_short', 'the free space fell below the 1 GiB floor', 'Free space.'); };
    const got = await seedCounting(dir, { seedId: 'seed-df1', diskFloor: floor }).then(r => `resolved:${r.replays.length}`, e => e);
    expect(got).toBeInstanceOf(SeedStop);
    expect((got as SeedStop).code).toBe('seed_disk_short');
    const read = readSeedProgress(dir, null, { keep: true });
    expect(read.kind === 'ok' && read.progress.intent !== null).toBe(true);
    const res = await seedCounting(dir, { seedId: 'seed-df1' });
    const one = await seedOnce(tempDir(), { seedId: 'seed-df1' });
    expect(res.digests).toEqual(one.digests);
  });

  withAddon('a replay that displaced an earlier page, crashed, then emptied its interval and crashed again still settles', async () => {
    await fillMany();
    const dir = tempDir();
    const { ids } = await crashAtPagesCall(dir, 'seed-rr5', 3);
    const earlier = await primary.executeRaw<{ id: number; slug: string }>(`SELECT id, slug FROM pages WHERE id < $1 ORDER BY id DESC LIMIT 1`, [ids[0]!]);
    await primary.executeRaw(`DELETE FROM pages WHERE id = $1`, [earlier[0]!.id]);
    await primary.executeRaw(`UPDATE pages SET slug = $1 WHERE id = $2`, [earlier[0]!.slug, ids[ids.length - 1]!]);
    await expect(seedOnce(dir, { seedId: 'seed-rr5', faults: { afterReplay: () => { throw new Crash('second kill'); } } })).rejects.toBeInstanceOf(Crash);
    await primary.executeRaw(`DELETE FROM pages WHERE id = ANY($1::int[])`, [ids]);
    await expect(seedOnce(dir, { seedId: 'seed-rr5', faults: { afterReplay: () => { throw new Crash('third kill'); } } })).rejects.toBeInstanceOf(Crash);
    const res = await seedOnce(dir, { seedId: 'seed-rr5' });
    const one = await seedOnce(tempDir(), { seedId: 'seed-rr5' });
    expect(res.digests).toEqual(one.digests);
    expect(res.record.copy.uncertain.some(u => u.relation === 'pages' && u.outcome === 'replayed')).toBe(true);
  });

  /** A primary whose replay reads (every keyset read before the first replay ends) time out when `tooBig(limit)`; it records the limits asked and each piece's statement_timeout. */
  function slowReplayReads(tooBig: (limit: number) => boolean) {
    const limits: number[] = [];
    const deadlines: number[] = [];
    let replaying = true;
    const slow = Object.create(primary, {
      executeRaw: {
        value: function (this: unknown, sql: string, params?: unknown[], o?: unknown) {
          const limit = replaying ? /LIMIT (\d+)\) AS p\b/.exec(sql)?.[1] : undefined;
          if (limit !== undefined) {
            limits.push(Number(limit));
            if (tooBig(Number(limit))) return Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
          }
          const dl = /set_config\('statement_timeout', '(\d+)'/.exec(sql)?.[1];
          if (replaying && dl !== undefined) deadlines.push(Number(dl));
          return (primary.executeRaw as (...a: unknown[]) => Promise<unknown>).call(this, sql, params, o);
        },
      },
    }) as typeof primary;
    return { slow, limits, deadlines, done: () => { replaying = false; } };
  }

  withAddon('a replay read that times out at 100 rows shrinks, keeps its cursor and finishes, never raising the deadline', async () => {
    await fillMany();
    const dir = tempDir();
    await crashAtPagesCall(dir, 'seed-rt1', 3);
    const { slow, limits, deadlines, done } = slowReplayReads(limit => limit > 30);
    const store = await open(dir);
    try {
      const res = await runPieceSeed(slow, store, opts(dir, { seedId: 'seed-rt1', faults: { afterReplay: done } }));
      const relations = Object.keys(res.record.relations).filter(r => !res.record.relations[r]!.absent);
      const digests = await storeDigests(store, res.record.seed_id, relations);
      const one = await seedOnce(tempDir(), { seedId: 'seed-rt1' });
      expect(digests).toEqual(one.digests);
    } finally {
      await store.close();
    }
    expect(limits.slice(0, 3)).toEqual([100, 50, 25]);
    expect(new Set(deadlines).size).toBe(1);
    expect(readSeedProgress(dir, null, { keep: true }).kind).toBe('none');
  });

  withAddon('a replay read that times out down to one row stops and keeps the intent and the replay baseline', async () => {
    await fillMany();
    const dir = tempDir();
    await crashAtPagesCall(dir, 'seed-rt2', 3);
    const { slow, limits, done } = slowReplayReads(() => true);
    const store = await open(dir);
    let err: unknown;
    try {
      err = await runPieceSeed(slow, store, opts(dir, { seedId: 'seed-rt2' })).catch(e => e);
    } finally {
      await store.close();
    }
    expect(err).toBeInstanceOf(SeedStop);
    expect((err as SeedStop).code).toBe('seed_piece_timeout');
    expect((err as SeedStop).reason).toBe('one_row');
    expect(limits).toEqual([100, 50, 25, 12, 6, 3, 1]);
    const read = readSeedProgress(dir, null, { keep: true });
    expect(read.kind === 'ok' && read.progress.intent !== null && read.progress.intent.replay !== undefined).toBe(true);
    done();
    const res = await seedOnce(dir, { seedId: 'seed-rt2' });
    const one = await seedOnce(tempDir(), { seedId: 'seed-rt2' });
    expect(res.digests).toEqual(one.digests);
  });
});

describe('counts', () => {
  withAddon('a gap table counted empty by a stopped run and filled before the resume is counted again', async () => {
    await fillMany(6);
    await primary.executeRaw(`CREATE TABLE IF NOT EXISTS zz_gap_probe (id integer PRIMARY KEY)`);
    try {
      const dir = tempDir();
      const ac = new AbortController();
      await expect(seedOnce(dir, { seedId: 'seed-gap', signal: ac.signal, onEvent: e => { if (e.kind === 'count' && e.relation === 'gap:zz_gap_probe') ac.abort(); } })).rejects.toBeInstanceOf(SeedStop);
      const read = readSeedProgress(dir, null, { keep: true });
      expect(read.kind === 'ok' && read.progress.counts['gap:zz_gap_probe']).toMatchObject({ done: true, n: 0 });
      await primary.executeRaw(`INSERT INTO zz_gap_probe (id) VALUES (1)`);
      const res = await seedOnce(dir, { seedId: 'seed-gap' });
      expect(res.record.unseeded_gap_rows.zz_gap_probe).toBe(1);
    } finally {
      await primary.executeRaw(`DROP TABLE IF EXISTS zz_gap_probe`);
    }
  });

  withAddon('a filtered count is bounded by the key range, and counts the same across many ranges', async () => {
    await fillMany(2);
    const statuses = ['completed', 'completed', 'waiting', 'completed', 'completed', 'completed', 'active', 'completed', 'completed'];
    for (const [i, status] of statuses.entries()) await primary.executeRaw(`INSERT INTO minion_jobs (submission_authority, name, status, data, queue, priority) VALUES ('{"version":1,"kind":"application"}'::jsonb, $1, $2, '{}'::jsonb, 'default', 0)`, [`job-${i}`, status]);
    const statements: string[] = [];
    const dir = tempDir();
    const store = await open(dir);
    try {
      const res = await runPieceSeed(primary, store, opts(dir, {
        seedId: 'seed-filter', countRangeRows: 2,
        faults: { inPiece: (relation, tx) => { if (relation === 'minion_jobs') { const real = tx.executeRaw.bind(tx); tx.executeRaw = (async (sql: string, params?: unknown[]) => { statements.push(sql); return await real(sql, params); }) as typeof tx.executeRaw; } } },
      }));
      expect(res.record.non_terminal_jobs).toBe(2);
    } finally {
      await store.close();
    }
    // The statement that reads the range's edge never carries the filter: a sparse filter cannot make it scan the table.
    const edges = statements.filter(q => /OFFSET/.test(q));
    expect(edges.length).toBeGreaterThan(1);
    expect(edges.every(q => !/status/.test(q))).toBe(true);
  });
});

describe('readPiece', () => {
  test('the byte budget keeps the first row, stops before the budget and says it cut the read', async () => {
    await fillMany(10);
    const { relationRead } = await import('../src/shadow/seed.ts');
    void relationRead;
    const plan = {
      relation: 'pages',
      key: [{ name: 'id', type: 'integer' }],
      columns: [{ name: 'slug', type: 'text' }, { name: 'compiled_truth', type: 'text' }],
      select: 'SELECT t.id::text AS k0, t.slug::text AS c0, t.compiled_truth::text AS c1 FROM pages AS t',
      filter: null,
    } as never;
    const all = await readPiece(primary, plan, null, ['999999'], 1000, 1 << 30);
    expect(all.truncated).toBe(false);
    expect(all.rows.length).toBe(12);
    const one = await readPiece(primary, plan, null, ['999999'], 1000, 1);
    expect(one.rows.length).toBe(1);
    expect(one.truncated).toBe(true);
    const some = await readPiece(primary, plan, null, ['999999'], 1000, 300);
    expect(some.rows.length).toBeGreaterThan(1);
    expect(some.rows.length).toBeLessThan(12);
    expect(some.truncated).toBe(true);
    const limited = await readPiece(primary, plan, null, ['999999'], 5, 1 << 30);
    expect(limited.rows.length).toBe(5);
    expect(limited.truncated).toBe(false);
  });

  test('a first row over the row cap is never sent: the read throws with its size', async () => {
    await fillMany(3);
    await primary.executeRaw(`UPDATE pages SET compiled_truth = repeat('w', 5000) WHERE slug = 'notes/note-001'`);
    const plan = {
      relation: 'pages',
      key: [{ name: 'id', type: 'integer' }],
      columns: [{ name: 'slug', type: 'text' }, { name: 'compiled_truth', type: 'text' }],
      select: 'SELECT t.id::text AS k0, t.slug::text AS c0, t.compiled_truth::text AS c1 FROM pages AS t',
      filter: null,
    } as never;
    const [wide] = await primary.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/note-001'`);
    const err = await readPiece(primary, plan, [String(Number(wide!.id) - 1)], ['999999'], 10, 1 << 30, 4000).catch(e => e);
    expect(err).toBeInstanceOf(RowTooLarge);
    expect((err as RowTooLarge).bytes).toBeGreaterThan(5000);
    const ok = await readPiece(primary, plan, [String(Number(wide!.id) - 1)], ['999999'], 10, 1 << 30, 100_000);
    expect(ok.rows[0]!.values.compiled_truth).toHaveLength(5000);
  });

  test('an oversized row after a small first row is refused too, never returned with its columns blanked', async () => {
    await fillMany(3);
    await primary.executeRaw(`UPDATE pages SET compiled_truth = repeat('w', 5000) WHERE slug = 'notes/note-001'`);
    const plan = {
      relation: 'pages',
      key: [{ name: 'id', type: 'integer' }],
      columns: [{ name: 'slug', type: 'text' }, { name: 'compiled_truth', type: 'text' }],
      select: 'SELECT t.id::text AS k0, t.slug::text AS c0, t.compiled_truth::text AS c1 FROM pages AS t',
      filter: null,
    } as never;
    const [small] = await primary.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/note-000'`);
    // The piece budget (1 GiB) is above the row cap (4000), as with a lowered `rowCapBytes`: the second row fits the piece but not the cap.
    const err = await readPiece(primary, plan, [String(Number(small!.id) - 1)], ['999999'], 10, 1 << 30, 4000).catch(e => e);
    expect(err).toBeInstanceOf(RowTooLarge);
    expect((err as RowTooLarge).bytes).toBeGreaterThan(5000);
    expect((err as RowTooLarge).cap).toBe(4000);
  });

  withAddon('a seed that meets a row over the row cap stops with its own reason and keeps its progress', async () => {
    await fillMany(3);
    await primary.executeRaw(`UPDATE pages SET compiled_truth = repeat('w', 5000) WHERE slug = 'notes/note-001'`);
    const dir = tempDir();
    const err = await seedOnce(dir, { seedId: 'seed-wide', rowCapBytes: 4000 }).catch(e => e);
    expect(err).toBeInstanceOf(SeedStop);
    expect((err as SeedStop).code).toBe('seed_import_failed');
    expect((err as SeedStop).reason).toBe('row_too_large');
    expect(readSeedProgress(dir, null, { keep: true }).kind).toBe('ok');
    expect((await seedOnce(dir, { seedId: 'seed-wide' })).record.relations.pages!.rows_read).toBe(5);
  });
});

describe('the cancel confirmation is bounded', () => {
  withAddon('a poll of the server that never answers ends as cancel_unconfirmed inside the confirmation window', async () => {
    await fillMany(2);
    const dir = tempDir();
    let polls = 0;
    // A primary that reports the Postgres capability, and whose catalog poll never returns (a stalled checkout).
    const stalled = Object.create(primary, {
      capabilities: { value: new Set([...primary.capabilities, 'postgres_admin']) },
      executeRaw: {
        value: function (this: unknown, sql: string, params?: unknown[], o?: unknown) {
          if (sql.includes('pg_stat_activity WHERE pid')) { polls++; return new Promise(() => undefined); }
          return (primary.executeRaw as (...a: unknown[]) => Promise<unknown>).call(this, sql, params, o);
        },
      },
    }) as typeof primary;
    const store = await open(dir);
    const t0 = Date.now();
    try {
      let hit = false;
      const err = await runPieceSeed(stalled, store, opts(dir, {
        faults: { inPiece: relation => { if (relation === 'pages' && !hit) { hit = true; throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); } } },
      })).catch(e => e);
      expect(err).toBeInstanceOf(SeedStop);
      expect((err as SeedStop).reason).toBe('cancel_unconfirmed');
      expect(polls).toBe(1);
      expect(Date.now() - t0).toBeLessThan(15_000);
    } finally {
      await store.close();
    }
  }, 30_000);
});

describe('preflight probes and read-only progress reads', () => {
  withAddon('a preflight probe that cannot confirm its cancel stops the seed instead of going on to a piece', async () => {
    await fillMany(2);
    let stopped = 0;
    // Piece 0 of the preflight is the catalog read; every later preflight piece is a probe.
    for (const nth of [1, 2, 3]) {
      const dir = tempDir();
      let preflightPieces = 0;
      let afterPreflight = 0;
      const res = await seedOnce(dir, {
        faults: {
          inPiece: relation => {
            if (relation !== 'preflight') { afterPreflight++; return; }
            if (preflightPieces++ === nth) throw Object.assign(new Error('cancel not confirmed'), { cancelFailure: new Error('57014') });
          },
        },
      }).catch(e => e);
      if (preflightPieces <= nth) continue; // fewer probes than this index
      stopped++;
      expect(res).toBeInstanceOf(SeedStop);
      expect((res as SeedStop).code).toBe('seed_piece_timeout');
      expect((res as SeedStop).reason).toBe('cancel_unconfirmed');
      expect(afterPreflight).toBe(0);
    }
    expect(stopped).toBeGreaterThan(0);
  });

  withAddon('a progress file of the right version with no body is corrupt for the read-only readers too', async () => {
    const dir = tempDir();
    writeFileSync(seedProgressPath(dir), JSON.stringify({ version: 1 }), { mode: 0o600 });
    const r = readSeedProgress(dir, null, { keep: false });
    expect(r.kind).toBe('corrupt');
    expect(seedPartialView(dir, 'absent')?.state).toBe('orphaned');
  });

  withAddon('a Ctrl-C that arrives during the final checks stops the seed before seed.json is published', async () => {
    await fillMany(2);
    let events = 0;
    await seedOnce(tempDir(), { onEvent: e => { if (e.kind === 'count') events++; } });
    expect(events).toBeGreaterThan(0);
    const dir = tempDir();
    const ac = new AbortController();
    let seen = 0;
    const res = await seedOnce(dir, { signal: ac.signal, onEvent: e => { if (e.kind === 'count' && ++seen === events) ac.abort(); } }).catch(e => e);
    expect(res).toBeInstanceOf(SeedStop);
    expect((res as SeedStop).code).toBe('seed_interrupted');
    expect(readSeedRecord(dir)).toBeNull();
  });

  test('a progress file whose intent holds the sort key of a long config key (2,050 characters) is still valid', () => {
    const arity = new Map([['config', 1]]);
    const progress = {
      version: 1, seed_id: 'seed-x', started_at: '2026-11-29T00:00:00.000Z', primary_engine: 'pglite',
      binding: { store: { dev: '1', ino: '2' }, primary: { brain: 'host' }, compat: 'c' },
      relations: {}, values: {}, deferred: {}, uncertain: [],
      intent: { relation: 'config', call: 1, rows: 1, last_key: ['k'.repeat(2050)], cursor_before: null, first_sort: 'ab'.repeat(2050) },
      counts: {}, copy: { pieces: 0, longest_piece_ms: 0, runs: [] },
    };
    expect(progressShapeError(progress, arity)).toBeNull();
    expect(progressShapeError(progress, null)).toBeNull();
  });
});

describe('the call log of the shadow child stays bounded', () => {
  const rec = (day: string, id: number): CallRecord => ({ ts: `${day}T12:00:00.000Z`, kind: 'rpc', method: 'state', id, pid: 1, wait_ms: 0, run_ms: 1, outcome: 'ok' });
  const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Record<string, unknown>);
  const CAP = 1_000;

  test('a day file stops at its byte cap with one marker, and the next day starts a new file', () => {
    const dir = tempDir();
    for (let i = 0; i < 200; i++) appendCallRecord(dir, rec('2026-11-30', i), CAP);
    const file = join(dir, 'calls', '2026-11-30.jsonl');
    const size = statSync(file).size;
    expect(size).toBeLessThan(CAP + 400); // the record that crossed the cap, plus the marker
    const got = lines(file);
    expect(got.filter(r => r.kind === 'capped')).toEqual([expect.objectContaining({ kind: 'capped', cap_bytes: CAP })]);
    expect(got[got.length - 1]!.kind).toBe('capped');
    appendCallRecord(dir, rec('2026-11-30', 999), CAP);
    expect(statSync(file).size).toBe(size); // a capped file takes nothing more
    appendCallRecord(dir, rec('2026-12-01', 1), CAP);
    expect(lines(join(dir, 'calls', '2026-12-01.jsonl'))).toHaveLength(1);
  });

  test('the default cap is generous enough for a normal day and a record never fails the call it describes', () => {
    expect(CALL_LOG_DAY_BYTES).toBeGreaterThanOrEqual(16 * 1024 * 1024);
    const dir = tempDir();
    appendCallRecord(dir, rec('2026-11-30', 1));
    appendCallRecord(dir, rec('2026-11-30', 2));
    expect(lines(join(dir, 'calls', '2026-11-30.jsonl')).map(r => r.id)).toEqual([1, 2]);
    // A path that cannot be sized as a file: the append is skipped and nothing throws.
    mkdirSync(join(dir, 'calls', '2026-11-29.jsonl'));
    expect(() => appendCallRecord(dir, rec('2026-11-29', 1), CAP)).not.toThrow();
  });

  test('starting a new day file removes the oldest day files beyond the retention', () => {
    const dir = tempDir();
    const day = (n: number) => `2026-10-${String(n).padStart(2, '0')}`;
    for (let n = 1; n <= CALL_LOG_KEEP_DAYS + 3; n++) appendCallRecord(dir, rec(day(n), n));
    const kept = readdirSync(join(dir, 'calls')).sort();
    expect(kept).toHaveLength(CALL_LOG_KEEP_DAYS);
    expect(kept[0]).toBe(`${day(4)}.jsonl`);
    expect(kept[kept.length - 1]).toBe(`${day(CALL_LOG_KEEP_DAYS + 3)}.jsonl`);
  });
});
