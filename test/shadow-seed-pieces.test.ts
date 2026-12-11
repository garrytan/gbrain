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
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore } from '../src/core/rust-engine/store.ts';
import { LATEST_SCHEMA_VERSION } from '../src/core/schema-migrations/latest.generated.ts';
import { readPiece, RowTooLarge, runPieceSeed, SeedStop, type PieceSeedOptions, type PieceTarget } from '../src/shadow/seed-pieces.ts';
import { progressShapeError, readSeedIncomplete, readSeedProgress, seedPartialView, seedProgressPath, writeSeedProgress } from '../src/shadow/seed-progress.ts';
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
  withAddon('an old progress file without fingerprint context is refused without importing rows', async () => {
    await fillMany();
    const dir = tempDir();
    class Crash extends Error {}
    await expect(seedOnce(dir, { seedId: 'seed-progress-context', faults: { afterImport: () => { throw new Crash('stop'); } } })).rejects.toBeInstanceOf(Crash);
    const read = readSeedProgress(dir, null, { keep: true });
    if (read.kind !== 'ok') throw new Error('expected progress');
    const old = { ...read.progress } as Record<string, unknown>;
    delete old.fingerprint_context;
    writeFileSync(seedProgressPath(dir), JSON.stringify(old), { mode: 0o600 });
    const store = await open(dir);
    try {
      const error = await runPieceSeed(primary, store, opts(dir, { seedId: 'seed-progress-context' })).catch(e => e);
      expect(error).toMatchObject({ code: 'seed_progress_corrupt', reason: 'damaged' });
    } finally {
      await store.close();
    }
  });

  withAddon('a changed fingerprint context refuses a resume before importing rows', async () => {
    await fillMany();
    const dir = tempDir();
    class Crash extends Error {}
    await expect(seedOnce(dir, { seedId: 'seed-context-mismatch', faults: { afterImport: () => { throw new Crash('stop'); } } })).rejects.toBeInstanceOf(Crash);
    const read = readSeedProgress(dir, null, { keep: true });
    if (read.kind !== 'ok') throw new Error('expected progress');
    writeSeedProgress(dir, { ...read.progress, fingerprint_context: 'en-us-v1' });
    const store = await open(dir);
    try {
      const error = await runPieceSeed(primary, store, opts(dir, { seedId: 'seed-context-mismatch' })).catch(e => e);
      expect(error).toMatchObject({ code: 'seed_progress_mismatch', reason: 'fingerprint_context_changed' });
    } finally {
      await store.close();
    }
  });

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

/** Rows that make the store skip (config equal to its defaults), drop (a retired chunk, a different config version) and lose a value (an emotional weight with no salience touch time). Undated facts ride along: the seed keeps them undated, so they are no loss. */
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
  // A weight the store cannot place in time: the seed records `emotional_weight_without_touch` for each such page.
  await primary.executeRaw(`UPDATE pages SET emotional_weight = 0.5, salience_touched_at = NULL WHERE slug LIKE 'notes/%'`);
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
  return {
    configureSeedFingerprintContext: s.configureSeedFingerprintContext.bind(s),
    importRelation: s.importRelation.bind(s),
    close: async () => { await s.close(); rmSync(d, { recursive: true, force: true }); },
  };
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
    expect(one.record.losses.values.emotional_weight_without_touch).toBeGreaterThan(0);
    // An undated fact is copied undated (valid_from NULL, as on the primary), so it is no loss.
    expect(one.record.losses.values.fact_unknown_event_date).toBeUndefined();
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

  withAddon('a ledger array with a NULL element stops the seed by name, and its repair changes only that one revision', async () => {
    await fillMany(2);
    const [page] = await primary.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/note-001'`);
    const id = Number(page!.id);
    // Two revisions of one page (the ledger key is source_id, page_id, content_hash, extractor_version); only hash-1 holds a NULL element.
    await primary.executeRaw(
      `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, trigger, cost_attempts)
       VALUES ('default', ${id}, 'hash-1', 1, 'notes/note-001', 'failed', 'backfill', '{1,NULL}'),
              ('default', ${id}, 'hash-0', 1, 'notes/note-001', 'failed', 'backfill', '{1,2}')`);
    const dir = tempDir();
    const err = await seedOnce(dir, { seedId: 'seed-null' }).catch(e => e);
    expect(err).toBeInstanceOf(SeedStop);
    const stop = err as SeedStop;
    expect(stop.code).toBe('seed_import_failed');
    expect(stop.reason).toBe('null_array_element');
    expect(readSeedProgress(dir, null, { keep: true }).kind).toBe('ok');
    // The suggested repair, run as given, touches the refused revision and no other.
    const repair = /UPDATE [^;]+;/.exec(stop.fix ?? '')?.[0];
    const touched = await primary.executeRaw<{ content_hash: string }>(`${repair!.slice(0, -1)} RETURNING content_hash`);
    expect(touched.map(r => r.content_hash)).toEqual(['hash-1']);
    expect(repair).toBe(`UPDATE chronicle_page_state SET cost_attempts = array_remove(cost_attempts, NULL) WHERE source_id = 'default' AND page_id = ${id} AND content_hash = 'hash-1' AND extractor_version = 1;`);
    expect(stop.message).toBe(`seed refused: NULL element in array column: chronicle_page_state.cost_attempts of source_id default, page_id ${id}, content_hash hash-1, extractor_version 1 on the brain database; the cursor did not move`);
    const rows = await primary.executeRaw<{ content_hash: string; cost_attempts: unknown }>(
      `SELECT content_hash, cost_attempts::text AS cost_attempts FROM chronicle_page_state WHERE page_id = ${id} ORDER BY content_hash`);
    expect(rows).toEqual([{ content_hash: 'hash-0', cost_attempts: '{1,2}' }, { content_hash: 'hash-1', cost_attempts: '{1}' }]);
    expect((await seedOnce(dir, { seedId: 'seed-null' })).record.relations.chronicle_page_state!.imported).toBe(2);
  });

  for (const [shape, value] of [['multidimensional', '{{1,NULL},{2,3}}'], ['explicitly bounded', '[0:1]={1,NULL}']] as const) {
    withAddon(`a ${shape} ledger array with a NULL element stops the seed by name and asks for a hand edit, with no SQL`, async () => {
      await fillMany(2);
      const [page] = await primary.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/note-001'`);
      const id = Number(page!.id);
      await primary.executeRaw(
        `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, trigger, cost_attempts)
         VALUES ('default', ${id}, 'hash-1', 1, 'notes/note-001', 'failed', 'backfill', '${value}')`);
      const dir = tempDir();
      const err = await seedOnce(dir, { seedId: 'seed-null-shaped' }).catch(e => e);
      expect(err).toBeInstanceOf(SeedStop);
      const stop = err as SeedStop;
      expect(stop.code).toBe('seed_import_failed');
      expect(stop.reason).toBe('null_array_element');
      expect(stop.message).toBe(`seed refused: NULL element in array column: chronicle_page_state.cost_attempts of source_id default, page_id ${id}, content_hash hash-1, extractor_version 1 (a multidimensional or explicitly bounded array) on the brain database; the cursor did not move`);
      expect(stop.fix).toContain(`edit that one row by hand on the brain database (source_id 'default', page_id ${id}, content_hash 'hash-1', extractor_version 1)`);
      expect(stop.fix).toContain('so cost_attempts is a flat array (one dimension, no [lo:hi]= bounds) with no NULL element');
      expect(stop.fix).not.toContain('array_remove');
      expect(stop.fix).not.toContain('UPDATE');
      expect(readSeedProgress(dir, null, { keep: true }).kind).toBe('ok');
      await primary.executeRaw(`UPDATE chronicle_page_state SET cost_attempts = '{1}' WHERE source_id = 'default' AND page_id = ${id} AND content_hash = 'hash-1' AND extractor_version = 1`);
      expect((await seedOnce(dir, { seedId: 'seed-null-shaped' })).record.relations.chronicle_page_state!.imported).toBe(1);
    });
  }

  // A content_hash the seed does not quote (a quote, backslash or apostrophe; over 256 characters) keeps the named stop
  // and its row key, and the fix is a hand edit with no SQL, never the generic store_error.
  for (const [what, hashSql, value, shaped] of [
    ['a quote, a backslash and an apostrophe', `'it''s "odd" \\ hash'`, '{1,NULL}', false],
    ['300 characters', `repeat('h', 300)`, '{{1,NULL},{2,3}}', true],
  ] as const) {
    withAddon(`a ledger array with a NULL element whose content_hash holds ${what} still stops by name and asks for a hand edit`, async () => {
      await fillMany(2);
      const [page] = await primary.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/note-001'`);
      const id = Number(page!.id);
      await primary.executeRaw(
        `INSERT INTO chronicle_page_state (source_id, page_id, content_hash, extractor_version, slug, state, trigger, cost_attempts)
         VALUES ('default', ${id}, ${hashSql}, 3, 'notes/note-001', 'failed', 'backfill', '${value}')`);
      const dir = tempDir();
      const err = await seedOnce(dir, { seedId: 'seed-null-unquoted' }).catch(e => e);
      expect(err).toBeInstanceOf(SeedStop);
      const stop = err as SeedStop;
      expect(stop.code).toBe('seed_import_failed');
      expect(stop.reason).toBe('null_array_element');
      expect(stop.message).toBe(`seed refused: NULL element in array column: chronicle_page_state.cost_attempts of source_id default, page_id ${id}, a content_hash the seed does not quote, extractor_version 3${shaped ? ' (a multidimensional or explicitly bounded array)' : ''} on the brain database; the cursor did not move`);
      expect(stop.fix).toContain(`find the one revision of page_id ${id}, extractor_version 3, in source_id 'default' whose cost_attempts holds a NULL element and edit that row by hand on the brain database so cost_attempts is a flat array (one dimension, no [lo:hi]= bounds) with no NULL element`);
      expect(stop.fix).not.toContain('array_remove');
      expect(stop.fix).not.toContain('UPDATE');
      expect(readSeedProgress(dir, null, { keep: true }).kind).toBe('ok');
      await primary.executeRaw(`UPDATE chronicle_page_state SET cost_attempts = '{1}' WHERE source_id = 'default' AND page_id = ${id} AND content_hash = ${hashSql} AND extractor_version = 3`);
      expect((await seedOnce(dir, { seedId: 'seed-null-unquoted' })).record.relations.chronicle_page_state!.imported).toBe(1);
    });
  }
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
      version: 2, seed_id: 'seed-x', started_at: '2026-11-29T00:00:00.000Z', primary_engine: 'pglite', fingerprint_context: 'native-v1',
      binding: { store: { dev: '1', ino: '2' }, primary: { brain: 'host' }, compat: 'c' },
      relations: {}, values: {}, deferred: {}, uncertain: [],
      intent: { relation: 'config', call: 1, rows: 1, last_key: ['k'.repeat(2050)], cursor_before: null, first_sort: 'ab'.repeat(2050) },
      counts: {}, copy: { pieces: 0, longest_piece_ms: 0, runs: [] },
    };
    expect(progressShapeError(progress, arity)).toBeNull();
    expect(progressShapeError(progress, null)).toBeNull();
  });
});
